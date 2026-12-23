import { z } from "zod";
import { INTEGRATIONS, type StoredEvent } from "@karatos/core";
import { periodOf, type AskClock, type AskPeriod } from "./ask.js";
import { isDay } from "./brief.js";

/**
 * Views: what one chart or figure on a dashboard shows, written as a small
 * declarative spec rather than as a query.
 *
 * A spec names measures from a fixed catalog (VIEW_MEASURES), each a
 * read-only figure the instance works out from events it has already synced:
 * sales, refunds, stock, repairs, bench work, payouts and so on. It may split
 * them by one dimension, keep only some values of up to three, cover a period
 * on the store's calendar at a grain, and ask for a kind of chart. Nothing in
 * a spec is SQL or code, and nothing in it reaches the database except as the
 * event types its measures name.
 *
 * Every spec is checked twice: once for shape (validateViewSpec: the measures
 * exist, take the dimension and filters, and suit the chart), and once
 * against the organization's own data (viewProblems: the measure's
 * department is turned on and something has synced for it), so a view that
 * can't be answered says why instead of showing zeros.
 */

export const VIEW_SPEC_VERSION = 1;

export const VIEW_UNITS = ["count", "cents", "units", "minutes"] as const;
export type ViewUnit = (typeof VIEW_UNITS)[number];

export const VIEW_GRAINS = ["total", "day", "week", "month"] as const;
export type ViewGrain = (typeof VIEW_GRAINS)[number];

export const VIEW_CHARTS = ["number", "line", "bar", "stacked_bar", "pie", "table"] as const;
export type ViewChart = (typeof VIEW_CHARTS)[number];

/** What a measure can be split or filtered by. system is the integration an event came from. */
export const VIEW_DIMENSIONS = ["system", "channel", "sku", "category", "status", "stage", "jeweler", "reason", "metal", "direction"] as const;
export type ViewDimension = (typeof VIEW_DIMENSIONS)[number];

/** Periods named relative to today, so a saved view moves with the calendar. */
export const VIEW_RELATIVE_PERIODS = ["today", "yesterday", "this_week", "last_week", "this_month", "last_month", "this_year", "last_n_days"] as const;
export type ViewRelativePeriod = (typeof VIEW_RELATIVE_PERIODS)[number];

/** Most measures one view shows. */
export const VIEW_MAX_MEASURES = 4;
/** Most filters one view applies. */
export const VIEW_MAX_FILTERS = 3;
/** Most values one filter keeps. */
export const VIEW_MAX_FILTER_VALUES = 20;
/** Values of the dimension shown when a view names no limit; the rest are added up as "other". */
export const VIEW_DEFAULT_LIMIT = 10;
export const VIEW_MAX_LIMIT = 50;
/** How far back a snapshot measure (stock on hand, open repairs) looks for the latest state. */
export const VIEW_SNAPSHOT_LOOKBACK_DAYS = 366;
/** Most events read for one measure of one view. Past it the figures are marked partial, never guessed. */
export const VIEW_MAX_EVENTS = 20_000;

/**
 * One read-only figure the instance can compute. A flow adds up what
 * happened in the period; a snapshot is the state at the end of it, so it is
 * shown as one total.
 */
export interface ViewMeasure {
  id: string;
  label: string;
  unit: ViewUnit;
  /** The department whose events it is counted from; a view of it needs that department turned on. */
  department: string;
  eventTypes: readonly string[];
  kind: "flow" | "snapshot";
  dimensions: readonly ViewDimension[];
  /** True when parts can't be added up (an average), so it can't be a pie. */
  ratio?: boolean;
  /**
   * True when each event is one calendar day's figures, dated by its `day` as the vendor's account keeps it (ad
   * platforms), rather than at an instant: it counts in the store day of that name, at its latest version.
   */
  daily?: boolean;
  about: string;
}

const SALES = ["sale.completed"] as const;
const RETURNS = ["sale.returned"] as const;

/** The catalog: every measure a view can show. Read-only, worked out from synced events only. */
export const VIEW_MEASURES: readonly ViewMeasure[] = [
  { id: "gross_sales", label: "Gross sales", unit: "cents", department: "sales", eventTypes: SALES, kind: "flow", dimensions: ["system", "channel"], about: "the total of completed sales, before refunds" },
  { id: "sales_count", label: "Sales", unit: "count", department: "sales", eventTypes: SALES, kind: "flow", dimensions: ["system", "channel"], about: "how many sales were completed" },
  { id: "average_sale", label: "Average sale", unit: "cents", department: "sales", eventTypes: SALES, kind: "flow", dimensions: ["system", "channel"], ratio: true, about: "gross sales divided by the number of sales" },
  { id: "units_sold", label: "Units sold", unit: "units", department: "sales", eventTypes: SALES, kind: "flow", dimensions: ["system", "channel", "sku"], about: "pieces sold, from each sale's lines" },
  { id: "refunds", label: "Refunds", unit: "cents", department: "sales", eventTypes: RETURNS, kind: "flow", dimensions: ["system"], about: "the total refunded on returns" },
  { id: "refund_count", label: "Returns", unit: "count", department: "sales", eventTypes: RETURNS, kind: "flow", dimensions: ["system"], about: "how many returns were refunded" },
  { id: "net_sales", label: "Net sales", unit: "cents", department: "sales", eventTypes: [...SALES, ...RETURNS], kind: "flow", dimensions: ["system", "channel"], about: "gross sales less refunds; returns are listed under the channel \"returns\"" },
  { id: "abandoned_checkouts", label: "Abandoned checkouts", unit: "count", department: "sales", eventTypes: ["checkout.abandoned"], kind: "flow", dimensions: ["system"], about: "checkouts started and left without paying, each at its latest state; one completed later isn't counted" },
  { id: "abandoned_checkout_value", label: "Abandoned checkout value", unit: "cents", department: "sales", eventTypes: ["checkout.abandoned"], kind: "flow", dimensions: ["system"], about: "the total of checkouts left without paying, each at its latest state" },
  { id: "stock_on_hand", label: "Stock on hand", unit: "units", department: "inventory", eventTypes: ["inventory.counted"], kind: "snapshot", dimensions: ["system", "sku"], about: "the latest count of each item in each system at the end of the period" },
  { id: "listings", label: "Online listings", unit: "count", department: "inventory", eventTypes: ["product.updated"], kind: "snapshot", dimensions: ["system", "status"], about: "the website's products (Shopify, WooCommerce, BigCommerce, Wix, Squarespace) at the end of the period, each at its latest status (active, draft, archived, hidden); see catalog gaps" },
  { id: "units_received", label: "Units received", unit: "units", department: "inventory", eventTypes: ["inventory.received"], kind: "flow", dimensions: ["system", "sku", "category"], about: "pieces received into stock" },
  { id: "stock_adjusted", label: "Stock adjustments", unit: "units", department: "inventory", eventTypes: ["inventory.adjusted"], kind: "flow", dimensions: ["system", "sku", "reason"], about: "pieces added or taken off by adjustments (negative for removals)" },
  { id: "repairs_received", label: "Repairs taken in", unit: "count", department: "repairs", eventTypes: ["repair.received"], kind: "flow", dimensions: ["system"], about: "repair tickets opened" },
  { id: "repair_estimates", label: "Repair estimates", unit: "cents", department: "repairs", eventTypes: ["repair.received"], kind: "flow", dimensions: ["system"], about: "the estimates on repair tickets opened" },
  { id: "repairs_ready", label: "Repairs ready", unit: "count", department: "repairs", eventTypes: ["repair.status_changed"], kind: "flow", dimensions: ["system"], about: "repairs that reached ready for pickup" },
  { id: "open_repairs", label: "Open repairs", unit: "count", department: "repairs", eventTypes: ["repair.received", "repair.status_changed"], kind: "snapshot", dimensions: ["system", "status"], about: "repair tickets still received, at the bench or sent out at the end of the period" },
  { id: "bench_jobs_opened", label: "Bench jobs opened", unit: "count", department: "bench", eventTypes: ["bench_job.opened"], kind: "flow", dimensions: ["system", "metal"], about: "jobs started at the bench" },
  { id: "bench_labor_minutes", label: "Bench labor", unit: "minutes", department: "bench", eventTypes: ["bench_job.stage_recorded"], kind: "flow", dimensions: ["system", "stage", "jeweler"], about: "bench minutes recorded on stages" },
  { id: "qc_failures", label: "QC failures", unit: "count", department: "bench", eventTypes: ["bench_job.stage_recorded"], kind: "flow", dimensions: ["system", "stage", "jeweler"], about: "quality checks that failed; stage is the stage the work went back to" },
  { id: "payouts", label: "Payouts", unit: "cents", department: "finance", eventTypes: ["payout.updated"], kind: "flow", dimensions: ["system", "status"], about: "the amount of each payout, at its latest status" },
  { id: "payout_count", label: "Payouts made", unit: "count", department: "finance", eventTypes: ["payout.updated"], kind: "flow", dimensions: ["system", "status"], about: "how many payouts, each at its latest status" },
  { id: "custom_orders", label: "Custom orders", unit: "count", department: "custom_orders", eventTypes: ["custom_order.created"], kind: "flow", dimensions: ["system"], about: "custom orders taken" },
  { id: "custom_order_quotes", label: "Custom order quotes", unit: "cents", department: "custom_orders", eventTypes: ["custom_order.created"], kind: "flow", dimensions: ["system"], about: "the quotes on custom orders taken" },
  { id: "messages", label: "Messages", unit: "count", department: "clienteling", eventTypes: ["communication.message_logged"], kind: "flow", dimensions: ["system", "direction"], about: "texts, emails and chats logged" },
  { id: "calls", label: "Calls", unit: "count", department: "clienteling", eventTypes: ["communication.call_logged"], kind: "flow", dimensions: ["system", "direction"], about: "phone calls logged" },
  { id: "missed_calls", label: "Missed calls", unit: "count", department: "clienteling", eventTypes: ["communication.call_logged"], kind: "flow", dimensions: ["system", "direction"], about: "calls marked missed" },
  { id: "ad_spend", label: "Ad spend", unit: "cents", department: "marketing", eventTypes: ["ads.campaign_reported"], kind: "flow", dimensions: ["system"], daily: true, about: "what the ad platforms (Google Ads, Meta Ads, TikTok Ads, Pinterest Ads, Microsoft Ads) report spent, each campaign's day at its latest version; see marketing return" },
  { id: "product_views", label: "Product views", unit: "count", department: "sales", eventTypes: ["analytics.product_views_reported"], kind: "flow", dimensions: ["system", "sku"], daily: true, about: "times Google Analytics saw a piece viewed, each item's day at its latest version; sku is GA4's item id; see product performance" },
  { id: "product_adds_to_cart", label: "Adds to cart", unit: "count", department: "sales", eventTypes: ["analytics.product_views_reported"], kind: "flow", dimensions: ["system", "sku"], daily: true, about: "times Google Analytics saw a piece added to a cart, each item's day at its latest version; sku is GA4's item id" },
  { id: "ad_reported_sales", label: "Ad-reported sales", unit: "cents", department: "marketing", eventTypes: ["ads.campaign_reported"], kind: "flow", dimensions: ["system"], daily: true, about: "the conversion value each ad platform claims for itself; platforms overlap, so a total across them counts some sales more than once" },
];

export const VIEW_MEASURE_IDS = VIEW_MEASURES.map((m) => m.id) as [string, ...string[]];

export function measureById(id: string): ViewMeasure | undefined {
  return VIEW_MEASURES.find((m) => m.id === id);
}

const day = z.string().refine(isDay, "must be a day, such as 2026-11-18");

const RelativePeriod = z
  .object({
    kind: z.literal("relative"),
    name: z.enum(VIEW_RELATIVE_PERIODS),
    /** For last_n_days only. */
    days: z.number().int().min(1).max(366).optional(),
  })
  .strict();
const FixedPeriod = z.object({ kind: z.literal("fixed"), from: day, to: day }).strict();

export const ViewSpecSchema = z
  .object({
    version: z.literal(VIEW_SPEC_VERSION),
    title: z.string().trim().min(1).max(120),
    measures: z.array(z.enum(VIEW_MEASURE_IDS)).min(1).max(VIEW_MAX_MEASURES),
    dimension: z.enum(VIEW_DIMENSIONS).optional(),
    filters: z
      .array(z.object({ dimension: z.enum(VIEW_DIMENSIONS), values: z.array(z.string().trim().min(1).max(100)).min(1).max(VIEW_MAX_FILTER_VALUES) }).strict())
      .max(VIEW_MAX_FILTERS)
      .optional(),
    period: z.discriminatedUnion("kind", [RelativePeriod, FixedPeriod]),
    grain: z.enum(VIEW_GRAINS),
    chart: z.enum(VIEW_CHARTS),
    /** Values of the dimension shown; the rest are added up as "other". */
    limit: z.number().int().min(1).max(VIEW_MAX_LIMIT).optional(),
  })
  .strict();

export type ViewSpec = z.infer<typeof ViewSpecSchema>;
export type ViewPeriodSpec = ViewSpec["period"];

export type ViewSpecCheck = { ok: true; spec: ViewSpec } | { ok: false; problems: string[] };

const dimensionsText = (m: ViewMeasure) => m.dimensions.join(", ");

/** The rules a spec of the right shape must also meet, each broken one said in words. Empty when it meets them all. */
export function specProblems(spec: ViewSpec): string[] {
  const problems: string[] = [];
  const measures = spec.measures.map((id) => measureById(id)!);
  if (new Set(spec.measures).size !== spec.measures.length) problems.push("a measure is listed twice");
  const { period } = spec;
  if (period.kind === "relative" && (period.name === "last_n_days") !== (period.days !== undefined)) {
    problems.push(period.name === "last_n_days" ? "a last_n_days period needs days, from 1 to 366" : `days goes only with last_n_days, not ${period.name}`);
  }
  if (period.kind === "fixed" && period.from > period.to) problems.push(`${period.from} is after ${period.to}; put the earlier day first`);
  if (spec.dimension) {
    for (const m of measures) if (!m.dimensions.includes(spec.dimension)) problems.push(`${m.label.toLowerCase()} can't be split by ${spec.dimension}; it can be split by ${dimensionsText(m)}`);
  }
  const filtered = new Set<string>();
  for (const f of spec.filters ?? []) {
    if (filtered.has(f.dimension)) problems.push(`${f.dimension} is filtered twice; put all its values in one filter`);
    filtered.add(f.dimension);
    for (const m of measures) if (!m.dimensions.includes(f.dimension)) problems.push(`${m.label.toLowerCase()} can't be filtered by ${f.dimension}; it can be filtered by ${dimensionsText(m)}`);
  }
  const snapshot = measures.filter((m) => m.kind === "snapshot");
  if (snapshot.length && spec.grain !== "total") problems.push(`${snapshot[0]!.label.toLowerCase()} is the state at the end of the period, so its grain must be total`);
  if (spec.limit !== undefined && !spec.dimension) problems.push("limit goes only with a dimension");
  const units = new Set(measures.map((m) => m.unit));
  const overTime = spec.grain !== "total";
  switch (spec.chart) {
    case "number":
      if (overTime || spec.dimension) problems.push("a number shows one total per measure, so it takes grain total and no dimension");
      break;
    case "line":
      if (!overTime) problems.push("a line chart shows change over time, so it needs a grain of day, week or month");
      break;
    case "bar":
      if (!overTime && !spec.dimension) problems.push("a bar chart needs a dimension or a grain of day, week or month");
      break;
    case "stacked_bar":
      if (!overTime || !spec.dimension) problems.push("a stacked bar chart needs both a dimension and a grain of day, week or month");
      break;
    case "pie":
      if (overTime || !spec.dimension || measures.length !== 1) problems.push("a pie chart shows one measure split by a dimension, with grain total");
      else if (measures[0]!.ratio) problems.push(`${measures[0]!.label.toLowerCase()} is an average, so its parts don't add up to a pie`);
      break;
    case "table":
      break;
  }
  if (["line", "bar", "stacked_bar"].includes(spec.chart) && units.size > 1) problems.push(`a ${spec.chart.replace("_", " ")} chart draws its measures on one axis, so they must share a unit; these are in ${[...units].join(" and ")}`);
  return problems;
}

/** Checks anything sent as a spec: its shape, then the rules a view must meet. */
export function validateViewSpec(input: unknown): ViewSpecCheck {
  const parsed = ViewSpecSchema.safeParse(input);
  if (!parsed.success) return { ok: false, problems: parsed.error.issues.map((i) => `${i.path.length ? `${i.path.join(".")}: ` : ""}${i.message}`) };
  const problems = specProblems(parsed.data);
  return problems.length ? { ok: false, problems } : { ok: true, spec: parsed.data };
}

// ---------------------------------------------------------------------------
// Periods

/** How ask's period reader names each relative period, so a view's period is read exactly as a question's. */
function periodPhrase(period: ViewPeriodSpec): string {
  if (period.kind === "fixed") return `${period.from} to ${period.to}`;
  if (period.name === "last_n_days") return `last ${period.days ?? 1} days`;
  return period.name.replace("_", " ");
}

/** A view's period as days and instants on the store's calendar, or why it can't be read today. */
export function resolveViewPeriod(period: ViewPeriodSpec, clock: AskClock): AskPeriod | { problem: string } {
  const read = periodOf(periodPhrase(period), clock);
  // Every phrase above is one periodOf reads, so null can't happen; it is treated as a problem all the same.
  if (read === null) return { problem: "the period couldn't be read" };
  return read;
}

/** A relative period as ask's period reader labels it, or null for a fixed one. Used to keep a question's period relative when it is saved. */
export function relativePeriodOf(label: string): ViewPeriodSpec | null {
  const head = label.split(" (")[0]!;
  const named: Record<string, ViewRelativePeriod> = {
    today: "today",
    yesterday: "yesterday",
    "this week": "this_week",
    "last week": "last_week",
    "this month": "this_month",
    "last month": "last_month",
    "this year": "this_year",
  };
  if (Object.hasOwn(named, head)) return { kind: "relative", name: named[head]! };
  const lastN = /^the last (\d{1,3}) days?$/.exec(head);
  if (lastN) return { kind: "relative", name: "last_n_days", days: Number(lastN[1]) };
  return null;
}

/** A period in words, for a title. */
export function periodWords(period: ViewPeriodSpec): string {
  if (period.kind === "fixed") return period.from === period.to ? period.from : `${period.from} to ${period.to}`;
  if (period.name === "last_n_days") return `last ${period.days} ${period.days === 1 ? "day" : "days"}`;
  return period.name.replace("_", " ");
}

// ---------------------------------------------------------------------------
// What the organization's data can answer

/** What the server knows about the organization's data when a view is checked. */
export interface ViewAvailability {
  /** Department ids turned on for the instance. */
  departments: readonly string[];
  /** The latest event of each measure's types up to now, or null when none has synced, by measure id. */
  latest: Readonly<Record<string, StoredEvent | null>>;
}

export type ViewProblemCode = "department_off" | "no_data" | "period";

export interface ViewProblem {
  /** The measure it is about; "period" for a period that can't be read today. */
  measure: string;
  code: ViewProblemCode;
  message: string;
}

/** Built integrations that feed a department, by name, at most five, for "connect one of …". */
export function integrationsFeeding(department: string): string[] {
  return INTEGRATIONS.filter((i) => i.status === "built" && (i.departments.includes(department) || (department === "bench" && i.departments.includes("manufacturing"))))
    .map((i) => i.name)
    .sort()
    .slice(0, 5);
}

/** Why each measure of a view can't be answered from this organization's data. Empty when every one can. */
export function viewProblems(spec: ViewSpec, availability: ViewAvailability): ViewProblem[] {
  const problems: ViewProblem[] = [];
  for (const id of spec.measures) {
    const m = measureById(id)!;
    const label = m.label.toLowerCase();
    if (!availability.departments.includes(m.department)) {
      problems.push({ measure: id, code: "department_off", message: `${label} comes from the ${m.department.replace("_", " ")} department, which isn't turned on for this instance (ENABLED_DEPARTMENTS)` });
      continue;
    }
    if (!availability.latest[id]) {
      const feeds = integrationsFeeding(m.department);
      const connect = feeds.length ? `; connect a system that sends them, such as ${feeds.join(", ")}` : "";
      problems.push({ measure: id, code: "no_data", message: `nothing has synced for ${label} yet: it is counted from ${m.eventTypes.join(" and ")} events and this instance has none${connect}` });
    }
  }
  return problems;
}
