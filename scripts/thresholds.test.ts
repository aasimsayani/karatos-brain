import { describe, expect, it } from "vitest";
import { parseThresholdsArgs, renderThresholds, requestThresholds, THRESHOLDS_CLI_TIMEOUT_MS, ThresholdsCliError, type ThresholdsCliReport } from "./thresholds.js";

const KEY = ["instance", "key", "0".repeat(40)].join("-");
const base = ["--url", "https://brain.example.test/some/path?x=1"];

const report = (over: Partial<ThresholdsCliReport> = {}): ThresholdsCliReport => ({
  generatedAt: "2026-12-01T22:00:00.000Z",
  period: { startDay: "2026-06-05", endDay: "2026-12-01", timeZone: "America/Chicago", days: 180 },
  truncated: false,
  note: "Suggestions only: nothing here changes a setting.",
  suggestions: [
    {
      setting: "AWAITING_REPLY_HOURS",
      unit: "business hours",
      current: 6,
      suggested: 3,
      change: "lower",
      sample: 30,
      confidence: "low",
      distribution: { median: 1, p90: 3, max: 7 },
      wouldRaise: { current: 4, suggested: 11, of: 31, what: "customer waits for a reply" },
    },
    {
      setting: "BENCH_STAGE_LIMIT_DAYS",
      stage: "finishing",
      unit: "days",
      current: 3,
      suggested: null,
      change: null,
      sample: 5,
      confidence: null,
      distribution: { median: 1, p90: 1, max: 1 },
      wouldRaise: { current: 0, suggested: null, of: 5, what: "spells in finishing and polish" },
      reason: "only 5 finished spells in finishing and polish in the period; at least 20 are needed before a suggestion means anything",
    },
    {
      setting: "BENCH_METAL_LOSS_PERCENT",
      unit: "percent",
      current: 3,
      suggested: null,
      change: null,
      sample: 0,
      confidence: null,
      distribution: null,
      wouldRaise: { current: 0, suggested: null, of: 0, what: "bench jobs weighed" },
      reason: "there are no finished bench jobs weighed in and out in the period, so there is nothing to suggest from",
    },
    { setting: "OTHER", unit: "widgets", current: 1, suggested: 2, change: "raise", sample: 300, confidence: "high", distribution: { median: 1, p90: 2, max: 3 }, wouldRaise: { current: 9, suggested: 3, of: 300, what: "widgets" } },
  ],
  ...over,
});

describe("thresholds arguments", () => {
  it("reads the instance and the period, and calls only GET /v1/thresholds/suggestions on the instance's origin", () => {
    expect(parseThresholdsArgs(base)).toEqual({ url: new URL("https://brain.example.test/v1/thresholds/suggestions"), json: false, timeoutMs: THRESHOLDS_CLI_TIMEOUT_MS });
    expect(parseThresholdsArgs([...base, "--days", "090", "--json"])).toEqual({ url: new URL("https://brain.example.test/v1/thresholds/suggestions?days=90"), json: true, timeoutMs: THRESHOLDS_CLI_TIMEOUT_MS });
    expect(parseThresholdsArgs(["--url", "http://localhost:8080", "--days", "7"]).url.toString()).toBe("http://localhost:8080/v1/thresholds/suggestions?days=7");
    expect(parseThresholdsArgs(["--url", "http://127.0.0.1:8080", "--days", "730"]).url.toString()).toBe("http://127.0.0.1:8080/v1/thresholds/suggestions?days=730");
  });

  it("turns down what it can't use, naming the problem", () => {
    const bad = (argv: string[]) => {
      try {
        parseThresholdsArgs(argv);
      } catch (error) {
        expect(error).toBeInstanceOf(ThresholdsCliError);
        return (error as Error).message;
      }
      return "accepted";
    };
    expect(bad([])).toBe("give --url, the instance's https address");
    expect(bad(["--url", "not a url"])).toBe("--url isn't a URL");
    expect(bad(["--url", "http://brain.example.test"])).toBe("--url must be https (http only for localhost)");
    expect(bad(["--url", "ftp://localhost"])).toBe("--url must be https (http only for localhost)");
    expect(bad(["--url", "https://user:pw@brain.example.test"])).toBe("--url can't carry a user name or password");
    expect(bad(["--url", "https://user@brain.example.test"])).toBe("--url can't carry a user name or password");
    for (const days of ["6", "731", "1000", "1.5", "-7", "x"]) expect(bad([...base, "--days", days]), days).toBe("--days must be a whole number from 7 to 730");
    expect(bad([...base, "--days"])).toBe("--days needs a value");
    expect(bad([...base, "--days", "--json"])).toBe("--days needs a value");
    expect(bad([...base, "--key", "x"])).toBe("unknown option --key");
    expect(bad([...base, "--json", "extra"])).toBe("unknown option extra");
  });
});

describe("thresholds request", () => {
  const args = parseThresholdsArgs([...base, "--days", "30"]);

  it("asks with the key, following no redirect", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const fetcher = (async (url: URL, init: RequestInit) => {
      seen.push({ url: url.toString(), init });
      return Response.json({ thresholds: report() });
    }) as unknown as typeof fetch;
    expect(await requestThresholds(args, ` ${KEY} `, fetcher)).toEqual(report());
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://brain.example.test/v1/thresholds/suggestions?days=30");
    expect(seen[0]!.init).toMatchObject({ method: "GET", redirect: "manual" });
    expect((seen[0]!.init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
    expect(seen[0]!.init.signal).toBeInstanceOf(AbortSignal);
  });

  it("says what went wrong without the key", async () => {
    const answer = (status: number, body: unknown) => (async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status })) as unknown as typeof fetch;
    await expect(requestThresholds(args, " ", answer(200, {}))).rejects.toThrow("set INSTANCE_API_KEY to the instance's API key");
    await expect(requestThresholds(args, KEY, answer(503, { error: "threshold calibration isn't set up on this instance" }))).rejects.toThrow("the instance answered HTTP 503: threshold calibration isn't set up on this instance");
    await expect(requestThresholds(args, KEY, answer(302, ""))).rejects.toThrow(/^the instance answered HTTP 302$/);
    await expect(requestThresholds(args, KEY, answer(200, { other: true }))).rejects.toThrow(/^the instance answered HTTP 200$/);
    await expect(requestThresholds(args, KEY, answer(201, { thresholds: report() }))).rejects.toThrow(/^the instance answered HTTP 201$/);
    await expect(requestThresholds(args, KEY, answer(403, { error: 7 }))).rejects.toThrow(/^the instance answered HTTP 403$/);
    const down = (async () => {
      throw new TypeError(`fetch failed for ${KEY}`);
    }) as unknown as typeof fetch;
    expect(((await requestThresholds(args, KEY, down).catch((e: unknown) => e)) as Error).message).toBe("the instance didn't answer (TypeError)");
    const odd = (async () => {
      throw "nope";
    }) as unknown as typeof fetch;
    await expect(requestThresholds(args, KEY, odd)).rejects.toThrow("the instance didn't answer (network error)");
  });
});

describe("thresholds report", () => {
  it("prints each setting with its suggestion or why there is none, and the evidence", () => {
    expect(renderThresholds(report())).toBe(
      [
        "Threshold suggestions, 2026-06-05 to 2026-12-01 (America/Chicago). Suggestions only: nothing here changes a setting.",
        "",
        "AWAITING_REPLY_HOURS: 6 open hours -> 3 open hours (lower, low confidence)",
        "  30 observed: median 1, 90th percentile 3, longest 7",
        "  customer waits for a reply raised: 4 of 31 now, 11 at the suggestion",
        "BENCH_STAGE_LIMIT_DAYS finishing: keep 3 days: no suggestion",
        "  only 5 finished spells in finishing and polish in the period; at least 20 are needed before a suggestion means anything",
        "  5 observed: median 1, 90th percentile 1, longest 1",
        "  spells in finishing and polish raised: 0 of 5 now",
        "BENCH_METAL_LOSS_PERCENT: keep 3%: no suggestion",
        "  there are no finished bench jobs weighed in and out in the period, so there is nothing to suggest from",
        "  bench jobs weighed raised: 0 of 0 now",
        "OTHER: 1 widgets -> 2 widgets (raise, high confidence)",
        "  300 observed: median 1, 90th percentile 2, longest 3",
        "  widgets raised: 9 of 300 now, 3 at the suggestion",
        "",
      ].join("\n"),
    );
    const atRisk = {
      setting: "CUSTOM_ORDER_AT_RISK_DAYS",
      unit: "days",
      current: 7,
      suggested: 4,
      change: "lower",
      sample: 25,
      confidence: "low",
      distribution: { median: 10, p90: 10, max: 10, p10: 4 },
      wouldRaise: { current: 6, suggested: 5, of: 26, what: "custom orders taken in the period" },
    };
    expect(renderThresholds(report({ suggestions: [atRisk] })).split("\n").slice(2, 5)).toEqual([
      "CUSTOM_ORDER_AT_RISK_DAYS: 7 days -> 4 days (lower, low confidence)",
      "  25 observed: median 10, 10th percentile 4, 90th percentile 10, longest 10",
      "  custom orders taken in the period raised: 6 of 26 now, 5 at the suggestion",
    ]);
    expect(renderThresholds(report({ truncated: true, suggestions: [] }))).toBe(
      "Threshold suggestions, 2026-06-05 to 2026-12-01 (America/Chicago). Suggestions only: nothing here changes a setting.\n\nThe history went past what one read takes, so its oldest part was left out.\n\n",
    );
  });
});
