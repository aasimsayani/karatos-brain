import { describe, expect, it, vi } from "vitest";
import { INTEGRATIONS, sha256Json, type ClaudeClient, type ClaudeRequest, type StoredEvent } from "@karatos/core";
import {
  ClaudeViewComposer,
  integrationsFeeding,
  measureById,
  parseViewQuestion,
  periodWords,
  redactQuestion,
  relativePeriodOf,
  resolveViewPeriod,
  titleOf,
  validateViewSpec,
  VIEW_EXAMPLES,
  VIEW_MEASURES,
  VIEW_OUTPUT_SCHEMA,
  VIEW_SYSTEM_PROMPT,
  viewProblems,
  type ViewSpec,
} from "../src/index.js";

const TZ = "America/New_York";
// Friday 2026-11-20, 10:00 in New York.
const NOW = new Date("2026-11-20T15:00:00.000Z");
const clock = { now: NOW, timeZone: TZ };

const spec = (extra: Partial<ViewSpec> = {}): ViewSpec => ({
  version: 1,
  title: "Gross sales",
  measures: ["gross_sales"],
  period: { kind: "relative", name: "this_month" },
  grain: "total",
  chart: "number",
  ...extra,
});

function built(question: string) {
  const parsed = parseViewQuestion(question, clock);
  if (parsed.status !== "built") throw new Error(`${question}: ${parsed.status}: ${"problem" in parsed ? parsed.problem : ""}`);
  return parsed;
}

const problemsOf = (input: unknown) => {
  const r = validateViewSpec(input);
  return r.ok ? [] : r.problems;
};

describe("view specs: the catalog", () => {
  it("has unique ids, each measure splitting by system and naming a department and event types", () => {
    const ids = VIEW_MEASURES.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const m of VIEW_MEASURES) {
      expect(m.dimensions, m.id).toContain("system");
      expect(m.eventTypes.length, m.id).toBeGreaterThan(0);
      expect(m.department, m.id).toMatch(/^[a-z_]+$/);
    }
    expect(measureById("gross_sales")?.unit).toBe("cents");
    expect(measureById("nope")).toBeUndefined();
  });
});

describe("view specs: validation", () => {
  it("accepts a well-formed spec", () => {
    expect(validateViewSpec(spec())).toEqual({ ok: true, spec: spec() });
    expect(validateViewSpec(spec({ measures: ["gross_sales", "refunds"], dimension: "system", chart: "table", limit: 5 })).ok).toBe(true);
    expect(validateViewSpec(spec({ period: { kind: "fixed", from: "2026-11-01", to: "2026-11-15" } })).ok).toBe(true);
  });

  it("rejects what isn't a spec, an unknown measure, extra fields and SQL in place of a measure", () => {
    expect(problemsOf("select * from events")[0]).toMatch(/expected object/);
    expect(problemsOf({ ...spec(), measures: ["gross_sales; drop table events"] }).join()).toMatch(/^measures\.0:/);
    expect(problemsOf({ ...spec(), sql: "select 1" }).join()).toMatch(/sql/);
    expect(problemsOf({ ...spec(), version: 2 }).join()).toMatch(/^version:/);
    expect(problemsOf({ ...spec(), measures: [] }).join()).toMatch(/measures/);
    expect(problemsOf({ ...spec(), measures: ["gross_sales", "refunds", "sales_count", "net_sales", "units_sold"] }).join()).toMatch(/measures/);
    expect(problemsOf({ ...spec(), title: "  " }).join()).toMatch(/title/);
    expect(problemsOf({ ...spec(), period: { kind: "fixed", from: "2026-02-30", to: "2026-03-01" } }).join()).toMatch(/must be a day/);
    expect(problemsOf({ ...spec(), filters: [{ dimension: "system", values: [] }] }).join()).toMatch(/filters\.0\.values/);
  });

  it("says why a spec breaks a rule", () => {
    expect(problemsOf(spec({ measures: ["gross_sales", "gross_sales"], chart: "table" }))).toContain("a measure is listed twice");
    expect(problemsOf(spec({ period: { kind: "relative", name: "last_n_days" } }))).toEqual(["a last_n_days period needs days, from 1 to 366"]);
    expect(problemsOf(spec({ period: { kind: "relative", name: "this_week", days: 3 } }))).toEqual(["days goes only with last_n_days, not this_week"]);
    expect(problemsOf(spec({ period: { kind: "fixed", from: "2026-11-15", to: "2026-11-01" } }))).toEqual(["2026-11-15 is after 2026-11-01; put the earlier day first"]);
    expect(problemsOf(spec({ measures: ["refunds"], dimension: "channel", chart: "bar" }))).toEqual(["refunds can't be split by channel; it can be split by system"]);
    expect(problemsOf(spec({ measures: ["stock_on_hand"], filters: [{ dimension: "channel", values: ["online"] }] }))).toEqual([
      "stock on hand can't be filtered by channel; it can be filtered by system, sku",
    ]);
    expect(
      problemsOf(spec({ filters: [{ dimension: "system", values: ["shopify"] }, { dimension: "system", values: ["square"] }] })),
    ).toEqual(["system is filtered twice; put all its values in one filter"]);
    expect(problemsOf(spec({ measures: ["stock_on_hand"], grain: "day", chart: "line" }))).toEqual(["stock on hand is the state at the end of the period, so its grain must be total"]);
    expect(problemsOf(spec({ limit: 3 }))).toEqual(["limit goes only with a dimension"]);
    // One day is a period too.
    expect(problemsOf(spec({ period: { kind: "fixed", from: "2026-11-01", to: "2026-11-01" } }))).toEqual([]);
  });

  it("checks that each chart suits the view", () => {
    expect(problemsOf(spec({ grain: "day" }))).toEqual(["a number shows one total per measure, so it takes grain total and no dimension"]);
    expect(problemsOf(spec({ dimension: "channel" }))).toEqual(["a number shows one total per measure, so it takes grain total and no dimension"]);
    expect(problemsOf(spec({ chart: "line" }))).toEqual(["a line chart shows change over time, so it needs a grain of day, week or month"]);
    expect(problemsOf(spec({ chart: "bar" }))).toEqual(["a bar chart needs a dimension or a grain of day, week or month"]);
    expect(problemsOf(spec({ chart: "bar", grain: "week" }))).toEqual([]);
    expect(problemsOf(spec({ chart: "bar", dimension: "channel" }))).toEqual([]);
    expect(problemsOf(spec({ chart: "stacked_bar", grain: "week" }))).toEqual(["a stacked bar chart needs both a dimension and a grain of day, week or month"]);
    expect(problemsOf(spec({ chart: "stacked_bar", dimension: "channel" }))).toEqual(["a stacked bar chart needs both a dimension and a grain of day, week or month"]);
    expect(problemsOf(spec({ chart: "stacked_bar", grain: "week", dimension: "channel" }))).toEqual([]);
    expect(problemsOf(spec({ chart: "pie" }))).toEqual(["a pie chart shows one measure split by a dimension, with grain total"]);
    expect(problemsOf(spec({ chart: "pie", dimension: "channel", grain: "day" }))).toEqual(["a pie chart shows one measure split by a dimension, with grain total"]);
    expect(problemsOf(spec({ chart: "pie", dimension: "channel", measures: ["gross_sales", "net_sales"] }))).toEqual(["a pie chart shows one measure split by a dimension, with grain total"]);
    expect(problemsOf(spec({ chart: "pie", dimension: "channel" }))).toEqual([]);
    expect(problemsOf(spec({ chart: "pie", dimension: "channel", measures: ["average_sale"] }))).toEqual(["average sale is an average, so its parts don't add up to a pie"]);
    expect(problemsOf(spec({ chart: "line", grain: "day", measures: ["gross_sales", "sales_count"] }))).toEqual([
      "a line chart draws its measures on one axis, so they must share a unit; these are in cents and count",
    ]);
    expect(problemsOf(spec({ chart: "line", grain: "day", measures: ["gross_sales", "refunds"] }))).toEqual([]);
    expect(problemsOf(spec({ chart: "bar", dimension: "channel", measures: ["gross_sales", "sales_count"] }))).toEqual([
      "a bar chart draws its measures on one axis, so they must share a unit; these are in cents and count",
    ]);
    expect(problemsOf(spec({ chart: "table", grain: "day", dimension: "channel", measures: ["gross_sales", "sales_count"] }))).toEqual([]);
  });
});

describe("view specs: periods", () => {
  it("reads each relative period as ask does, on the store's calendar", () => {
    const read = (p: ViewSpec["period"]) => {
      const r = resolveViewPeriod(p, clock);
      if ("problem" in r) throw new Error(r.problem);
      return [r.fromDay, r.toDay];
    };
    expect(read({ kind: "relative", name: "today" })).toEqual(["2026-11-20", "2026-11-20"]);
    expect(read({ kind: "relative", name: "yesterday" })).toEqual(["2026-11-19", "2026-11-19"]);
    expect(read({ kind: "relative", name: "this_week" })).toEqual(["2026-11-16", "2026-11-20"]);
    expect(read({ kind: "relative", name: "last_week" })).toEqual(["2026-11-09", "2026-11-15"]);
    expect(read({ kind: "relative", name: "this_month" })).toEqual(["2026-11-01", "2026-11-20"]);
    expect(read({ kind: "relative", name: "last_month" })).toEqual(["2026-10-01", "2026-10-31"]);
    expect(read({ kind: "relative", name: "this_year" })).toEqual(["2026-01-01", "2026-11-20"]);
    expect(read({ kind: "relative", name: "last_n_days", days: 30 })).toEqual(["2026-10-22", "2026-11-20"]);
    expect(read({ kind: "fixed", from: "2026-11-01", to: "2026-11-15" })).toEqual(["2026-11-01", "2026-11-15"]);
    // A fixed period running past today is read up to today.
    expect(read({ kind: "fixed", from: "2026-11-15", to: "2026-12-15" })).toEqual(["2026-11-15", "2026-11-20"]);
  });

  it("says when a period can't be read today", () => {
    expect(resolveViewPeriod({ kind: "fixed", from: "2026-12-01", to: "2026-12-05" }, clock)).toEqual({ problem: "2026-12-01 hasn't come yet in the store's time zone (today is 2026-11-20)" });
    expect(resolveViewPeriod({ kind: "fixed", from: "2024-01-01", to: "2026-01-01" }, clock)).toEqual({ problem: "a period can be at most 366 days" });
  });

  it("keeps relative periods relative and words them for titles", () => {
    expect(relativePeriodOf("this week (2026-11-16 to 2026-11-20)")).toEqual({ kind: "relative", name: "this_week" });
    expect(relativePeriodOf("today (2026-11-20)")).toEqual({ kind: "relative", name: "today" });
    expect(relativePeriodOf("the last 1 day (2026-11-20)")).toEqual({ kind: "relative", name: "last_n_days", days: 1 });
    expect(relativePeriodOf("the last 120 days (2026-07-24 to 2026-11-20)")).toEqual({ kind: "relative", name: "last_n_days", days: 120 });
    expect(relativePeriodOf("2026-11-01 to 2026-11-05")).toBeNull();
    expect(relativePeriodOf("November 2026 (2026-11-01 to 2026-11-20)")).toBeNull();
    expect(periodWords({ kind: "relative", name: "last_n_days", days: 1 })).toBe("last 1 day");
    expect(periodWords({ kind: "relative", name: "last_n_days", days: 7 })).toBe("last 7 days");
    expect(periodWords({ kind: "relative", name: "last_month" })).toBe("last month");
    expect(periodWords({ kind: "fixed", from: "2026-11-01", to: "2026-11-01" })).toBe("2026-11-01");
    expect(periodWords({ kind: "fixed", from: "2026-11-01", to: "2026-11-02" })).toBe("2026-11-01 to 2026-11-02");
    expect(titleOf(["gross_sales", "refunds", "net_sales"], "channel", "week", { kind: "relative", name: "this_month" })).toBe("Gross sales, refunds and net sales by channel, by week, this month");
  });
});

describe("view specs: what the organization's data can answer", () => {
  const event = { id: "e1" } as StoredEvent;
  it("is answerable when the department is on and something has synced", () => {
    expect(viewProblems(spec(), { departments: ["sales"], latest: { gross_sales: event } })).toEqual([]);
  });

  it("says when the department is off or nothing has synced, and what to connect", () => {
    const problems = viewProblems(spec({ measures: ["gross_sales", "open_repairs", "bench_jobs_opened"], chart: "table" }), {
      departments: ["sales", "repairs"],
      latest: { gross_sales: null, open_repairs: null, bench_jobs_opened: event },
    });
    expect(problems.map((p) => [p.measure, p.code])).toEqual([
      ["gross_sales", "no_data"],
      ["open_repairs", "no_data"],
      ["bench_jobs_opened", "department_off"],
    ]);
    expect(problems[0]!.message).toMatch(/^nothing has synced for gross sales yet: it is counted from sale\.completed events and this instance has none; connect a system that sends them, such as /);
    expect(problems[1]!.message).toContain("repair.received and repair.status_changed");
    expect(problems[2]!.message).toBe("bench jobs opened comes from the bench department, which isn't turned on for this instance (ENABLED_DEPARTMENTS)");
  });

  it("names built integrations that feed a department, or none", () => {
    const sales = integrationsFeeding("sales");
    expect(sales.length).toBeGreaterThan(0);
    expect(sales.length).toBeLessThanOrEqual(5);
    expect([...sales].sort()).toEqual(sales);
    expect(integrationsFeeding("no_such_department")).toEqual([]);
    // The workshop's systems feed the bench department too.
    const bench = integrationsFeeding("bench");
    expect(bench.some((name) => INTEGRATIONS.some((i) => i.name === name && i.departments.includes("manufacturing") && !i.departments.includes("bench")))).toBe(true);
    const none = viewProblems({ ...spec(), measures: ["gross_sales"] }, { departments: ["sales"], latest: {} });
    expect(none[0]!.message).toContain("such as");
  });
});

describe("view questions: the word matcher", () => {
  it.each([
    ["Gross sales by channel this month", { measures: ["gross_sales"], dimension: "channel", period: { kind: "relative", name: "this_month" }, grain: "total", chart: "bar" }],
    ["What sold this week?", { measures: ["gross_sales"], period: { kind: "relative", name: "this_week" }, grain: "total", chart: "number" }],
    ["net sales by week for the last 90 days", { measures: ["net_sales"], grain: "week", period: { kind: "relative", name: "last_n_days", days: 90 }, chart: "line" }],
    ["Units sold by sku last 30 days as a table", { measures: ["units_sold"], dimension: "sku", chart: "table", period: { kind: "relative", name: "last_n_days", days: 30 } }],
    ["How many refunds last month", { measures: ["refund_count"], period: { kind: "relative", name: "last_month" }, chart: "number" }],
    ["refunds and gross sales daily this week", { measures: ["refunds", "gross_sales"], grain: "day", chart: "line" }],
    ["average order value by channel yesterday", { measures: ["average_sale"], dimension: "channel", period: { kind: "relative", name: "yesterday" } }],
    ["number of sales per day this month", { measures: ["sales_count"], grain: "day" }],
    ["open repairs by status", { measures: ["open_repairs"], dimension: "status", period: { kind: "relative", name: "today" }, grain: "total", chart: "bar" }],
    ["repairs ready last week", { measures: ["repairs_ready"] }],
    ["repair estimates this year by month", { measures: ["repair_estimates"], grain: "month", period: { kind: "relative", name: "this_year" } }],
    ["bench labor by jeweler this month", { measures: ["bench_labor_minutes"], dimension: "jeweler" }],
    ["QC failures by stage last 30 days", { measures: ["qc_failures"], dimension: "stage" }],
    ["bench jobs opened by metal", { measures: ["bench_jobs_opened"], dimension: "metal" }],
    ["payouts by status last week", { measures: ["payouts"], dimension: "status", period: { kind: "relative", name: "last_week" } }],
    ["how many payouts this month", { measures: ["payout_count"] }],
    ["custom orders this month", { measures: ["custom_orders"] }],
    ["custom order quotes by month this year", { measures: ["custom_order_quotes"], grain: "month" }],
    ["missed calls by day this week", { measures: ["missed_calls"], grain: "day", chart: "line" }],
    ["calls and messages by direction this week", { measures: ["calls", "messages"], dimension: "direction", chart: "bar" }],
    ["stock on hand by sku", { measures: ["stock_on_hand"], dimension: "sku" }],
    ["online listings by status", { measures: ["listings"], dimension: "status" }],
    ["website listings by system", { measures: ["listings"], dimension: "system" }],
    ["units received by category last month", { measures: ["units_received"], dimension: "category" }],
    ["stock adjustments by reason this month", { measures: ["stock_adjusted"], dimension: "reason" }],
    ["gross sales by channel as a pie this month", { chart: "pie", dimension: "channel" }],
    ["gross sales by channel by week this month", { grain: "week", dimension: "channel", chart: "stacked_bar" }],
    ["gross sales trend last 90 days", { grain: "week", chart: "line" }],
    ["gross sales over time this year", { grain: "month" }],
    ["gross sales over time this week", { grain: "day" }],
    ["gross sales over time last 31 days", { grain: "day" }],
    ["gross sales over time last 32 days", { grain: "week" }],
    ["gross sales line chart this month", { chart: "line", grain: "day" }],
    ["sales from 2026-11-01 to 2026-11-15", { period: { kind: "fixed", from: "2026-11-01", to: "2026-11-15" } }],
    ["sales in October", { period: { kind: "fixed", from: "2026-10-01", to: "2026-10-31" } }],
  ])("%s", (question, expected) => {
    expect(built(question).spec).toMatchObject(expected);
  });

  it("reads filters for channels and systems", () => {
    expect(built("online sales this month").spec.filters).toEqual([{ dimension: "channel", values: ["online"] }]);
    expect(built("in-store and online sales this week").spec.filters).toEqual([{ dimension: "channel", values: ["online", "store"] }]);
    expect(built("refunds from Shopify last month").spec.filters).toEqual([{ dimension: "system", values: ["shopify"] }]);
    expect(built("sales on square and on shopify this week").spec.filters).toEqual([{ dimension: "system", values: ["square", "shopify"] }]);
    expect(built("sales in shopify this week").spec.filters).toEqual([{ dimension: "system", values: ["shopify"] }]);
    expect(built("sales on shopify or in shopify this week").spec.filters).toEqual([{ dimension: "system", values: ["shopify"] }]);
    // A word that isn't a system after "from" is no filter.
    expect(built("sales from the counter this week").spec.filters).toBeUndefined();
  });

  it("leaves out a channel the measure doesn't have, and says so", () => {
    const parsed = built("online refunds this week");
    expect(parsed.spec.filters).toBeUndefined();
    expect(parsed.notes).toEqual(["online names a sales channel, which refunds doesn't have, so it was left out."]);
  });

  it("covers the last 30 days, or today for a snapshot, when no period is named, and says so", () => {
    expect(built("gross sales by channel")).toMatchObject({ spec: { period: { kind: "relative", name: "last_n_days", days: 30 } }, notes: ["No period was named, so this covers the last 30 days."] });
    expect(built("stock on hand")).toMatchObject({ spec: { period: { kind: "relative", name: "today" } }, notes: ["No period was named, so this is as of today."] });
  });

  it("titles the view from its measures, split and period", () => {
    expect(built("gross sales and net sales by channel this month").spec.title).toBe("Gross sales and net sales by channel, this month");
    expect(built("net sales weekly last 60 days").spec.title).toBe("Net sales, by week, last 60 days");
  });

  it("shows at most four measures and says so", () => {
    const parsed = built("gross sales, refunds, net sales, units sold and average sale this week as a table");
    expect(parsed.spec.measures).toEqual(["gross_sales", "refunds", "net_sales", "units_sold"]);
    expect(parsed.notes).toContain("A view shows at most four measures; the first four named are shown.");
  });

  it("says when it can't tell what to show, with examples", () => {
    const parsed = parseViewQuestion("what's the weather like", clock);
    expect(parsed.status).toBe("unsupported");
    expect(parsed.status === "unsupported" && parsed.problem).toContain(`"${VIEW_EXAMPLES[0]}"`);
  });

  it("says why a view it understood can't be built", () => {
    expect(parseViewQuestion("refunds by channel this month", clock)).toEqual({
      status: "unsupported",
      problem: "That view can't be built: refunds can't be split by channel; it can be split by system.",
    });
    expect(parseViewQuestion("stock on hand by day this month", clock)).toMatchObject({ status: "unsupported", problem: expect.stringContaining("its grain must be total") });
  });

  it("says when the period can't be read", () => {
    expect(parseViewQuestion("sales on 11/12", clock)).toMatchObject({ status: "unclear", problem: expect.stringContaining("write dates as 2026-11-18") });
    expect(parseViewQuestion("sales from 2026-12-01 to 2026-12-05", clock)).toMatchObject({ status: "unclear", problem: expect.stringContaining("hasn't come yet") });
  });

  it("rejects a clock with no real time zone", () => {
    expect(() => parseViewQuestion("sales", { now: NOW, timeZone: "Nowhere/Else" })).toThrow(RangeError);
  });
});

// ---------------------------------------------------------------------------
// Claude, mocked: never the real API.

const usage = { inputTokens: 900, outputTokens: 120, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 };
const answer = (o: Record<string, unknown>) => ({
  answerable: true,
  reason: "",
  title: "Gross sales by channel",
  measures: ["gross_sales"],
  dimension: "channel",
  filterDimension: "none",
  filterValues: [],
  period: "this_month",
  days: 0,
  from: "",
  to: "",
  grain: "total",
  chart: "bar",
  ...o,
});
function client(reply: Partial<{ text: string; stopReason: string | null }> | Error, seen: ClaudeRequest[] = []): ClaudeClient {
  return async (request) => {
    seen.push(request);
    if (reply instanceof Error) throw reply;
    return { text: reply.text ?? "", stopReason: reply.stopReason ?? "end_turn", model: "claude-test", usage };
  };
}

describe("view questions: Claude", () => {
  it("sends only the redacted question and the catalog, and keeps a spec that passes the checks", async () => {
    const seen: ClaudeRequest[] = [];
    const composer = new ClaudeViewComposer({ client: client({ text: JSON.stringify(answer({})) }, seen) });
    const result = await composer.compose("Show me what jo@example.test bought, call 555-0142 or 555-0199 — sales split up by where they happened", clock);
    expect(result).toEqual({ status: "built", spec: { version: 1, title: "Gross sales by channel", measures: ["gross_sales"], dimension: "channel", period: { kind: "relative", name: "this_month" }, grain: "total", chart: "bar" }, model: "claude-test", usage });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.user).not.toContain("example.test");
    expect(seen[0]!.user).not.toContain("0199");
    expect(seen[0]!.user).not.toContain("0142");
    expect(seen[0]!.user).toContain("[redacted]");
    expect(seen[0]!.user).toContain("Today is 2026-11-20");
    expect(seen[0]!.system).toBe(VIEW_SYSTEM_PROMPT);
    expect(seen[0]!.schema).toBe(VIEW_OUTPUT_SCHEMA);
    for (const m of VIEW_MEASURES) expect(VIEW_SYSTEM_PROMPT).toContain(`- ${m.id} (`);
  });

  it("reads fixed and last_n_days periods, filters and a missing title", async () => {
    const fixed = await new ClaudeViewComposer({ client: client({ text: JSON.stringify(answer({ period: "fixed", from: "2026-11-01", to: "2026-11-10", filterDimension: "system", filterValues: ["shopify"], title: "" })) }) }).compose("x", clock);
    expect(fixed).toMatchObject({ status: "built", spec: { period: { kind: "fixed", from: "2026-11-01", to: "2026-11-10" }, filters: [{ dimension: "system", values: ["shopify"] }], title: "Gross sales by channel, 2026-11-01 to 2026-11-10" } });
    const lastN = await new ClaudeViewComposer({ client: client({ text: JSON.stringify(answer({ period: "last_n_days", days: 14, dimension: "none", chart: "number" })) }) }).compose("x", clock);
    expect(lastN).toMatchObject({ status: "built", spec: { period: { kind: "relative", name: "last_n_days", days: 14 } } });
    expect(lastN.status === "built" && "dimension" in lastN.spec).toBe(false);
    // Filter values with no filter dimension are no filter.
    const stray = await new ClaudeViewComposer({ client: client({ text: JSON.stringify(answer({ filterValues: ["shopify"] })) }) }).compose("x", clock);
    expect(stray.status).toBe("built");
    expect(stray.status === "built" && "filters" in stray.spec).toBe(false);
  });

  it("passes on Claude's reason when the catalog has nothing for the request", async () => {
    const r = await new ClaudeViewComposer({ client: client({ text: JSON.stringify(answer({ answerable: false, reason: "  The catalog has no weather.  " })) }) }).compose("x", clock);
    expect(r).toEqual({ status: "declined", reason: "The catalog has no weather.", model: "claude-test", usage });
    const blank = await new ClaudeViewComposer({ client: client({ text: JSON.stringify(answer({ answerable: false, reason: "" })) }) }).compose("x", clock);
    expect(blank).toMatchObject({ status: "declined", reason: "the catalog has nothing for that" });
  });

  it("rejects a spec that fails the checks, as any other spec would be", async () => {
    const r = await new ClaudeViewComposer({ client: client({ text: JSON.stringify(answer({ measures: ["refunds"], dimension: "channel" })) }) }).compose("x", clock);
    expect(r).toEqual({ status: "failed", reason: "Claude's view didn't pass the checks: refunds can't be split by channel; it can be split by system" });
    const sql = await new ClaudeViewComposer({ client: client({ text: JSON.stringify(answer({ measures: ["select * from events"] })) }) }).compose("x", clock);
    expect(sql.status).toBe("failed");
  });

  it("reports output that isn't a spec, refusals, truncation, errors and time-outs as failures", async () => {
    const compose = (reply: Parameters<typeof client>[0]) => new ClaudeViewComposer({ client: client(reply) }).compose("x", clock);
    expect(await compose({ text: "not json" })).toEqual({ status: "failed", reason: "Claude's answer wasn't a view spec" });
    expect(await compose({ text: "[1]" })).toEqual({ status: "failed", reason: "Claude's answer wasn't a view spec" });
    expect(await compose({ text: JSON.stringify({ answerable: true }) })).toEqual({ status: "failed", reason: "Claude's answer wasn't a view spec" });
    expect(await compose({ text: JSON.stringify(answer({ answerable: "yes" })) })).toEqual({ status: "failed", reason: "Claude's answer wasn't a view spec" });
    expect(await compose({ text: "{}", stopReason: "refusal" })).toEqual({ status: "failed", reason: "Claude declined to build a view for that request" });
    expect(await compose({ text: "{", stopReason: "max_tokens" })).toEqual({ status: "failed", reason: "Claude's answer was cut off" });
    const err = new Error("boom: secret detail");
    err.name = "APIConnectionError";
    expect(await compose(err)).toEqual({ status: "failed", reason: "Claude couldn't be reached (APIConnectionError)" });
    const odd = new Error("x");
    odd.name = "bad name with spaces";
    expect(await compose(odd)).toEqual({ status: "failed", reason: "Claude couldn't be reached (UnknownError)" });

    vi.useFakeTimers();
    try {
      let aborted = false;
      const hanging: ClaudeClient = (_r, { signal }) => {
        signal.addEventListener("abort", () => (aborted = true));
        return new Promise(() => {});
      };
      const pending = new ClaudeViewComposer({ client: hanging, timeoutMs: 1000 }).compose("x", clock);
      await vi.advanceTimersByTimeAsync(1000);
      expect(await pending).toEqual({ status: "failed", reason: "Claude didn't answer in time" });
      expect(aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the reasoner's model by default and rejects a time-out that isn't positive", () => {
    expect(new ClaudeViewComposer({ client: client({}) }).model).toMatch(/^claude-/);
    expect(() => new ClaudeViewComposer({ client: client({}), timeoutMs: 0 })).toThrow(RangeError);
    expect(() => new ClaudeViewComposer({ client: client({}), timeoutMs: Number.POSITIVE_INFINITY })).toThrow(RangeError);
  });

  it("redacts emails and long numbers word by word, keeping dates", () => {
    expect(redactQuestion("sales for ann@example.test since 2026-11-01, call 555-0123")).toBe("sales for [redacted] since 2026-11-01 call [redacted]");
    expect(redactQuestion("x".repeat(2000)).length).toBeLessThanOrEqual(500);
    expect(sha256Json({})).toBeTypeOf("string");
  });
});
