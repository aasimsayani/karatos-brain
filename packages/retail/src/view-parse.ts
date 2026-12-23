import { INTEGRATIONS } from "@karatos/core";
import { ASK_MAX_QUESTION_CHARS, normalizeQuestion, periodOf, type AskClock } from "./ask.js";
import { isTimeZone } from "./brief.js";
import {
  measureById,
  periodWords,
  relativePeriodOf,
  specProblems,
  VIEW_MEASURES,
  VIEW_SPEC_VERSION,
  type ViewChart,
  type ViewDimension,
  type ViewGrain,
  type ViewPeriodSpec,
  type ViewSpec,
} from "./views.js";

/**
 * Building a view from a question in plain words, with no model involved:
 * "gross sales by channel this month", "open repairs by status", "units sold
 * by sku last 30 days as a table". The measures, the split, filters such as
 * "online" or "from Shopify", the grain and the chart are matched by their
 * words; the period is read by ask's own period reader, so "last week" or
 * "2026-11-01 to 2026-11-15" mean the same here as they do to /v1/ask. A
 * relative period stays relative, so a saved view moves with the calendar.
 */

export type ViewParse =
  | { status: "built"; spec: ViewSpec; notes: string[] }
  | { status: "unsupported"; problem: string }
  | { status: "unclear"; problem: string };

/** Questions a view can be built from, listed when one isn't understood. */
export const VIEW_EXAMPLES = [
  "Gross sales by channel this month",
  "Net sales by week for the last 90 days",
  "Units sold by sku last 30 days as a table",
  "Refunds from Shopify last month",
  "Open repairs by status",
  "Bench labor by jeweler this month",
  "Payouts by status last week",
  "Missed calls by day this week",
] as const;

/**
 * Words for each measure, most specific first. A match is blanked out before
 * the next is tried, so "net sales" never also reads as gross sales and
 * "number of refunds" never also reads as refunds.
 */
const MEASURE_WORDS: readonly [string, RegExp][] = [
  ["ad_reported_sales", /\b(?:ad|ads|advertising) (?:reported )?(?:sales|revenue|conversions?|conversion value)\b|\bconversion value\b/],
  ["ad_spend", /\b(?:ad|ads|advertising|marketing) (?:spend|spending|costs?)\b|\bspend on (?:ads|advertising)\b|\bad budget\b/],
  ["product_adds_to_cart", /\b(?:adds?|added) to (?:carts?|bags?|baskets?)\b|\badd to cart\b/],
  ["product_views", /\b(?:product|item|piece|page) views\b|\bviews\b/],
  ["average_sale", /\baverage (?:sale|order|ticket|transaction)s?(?: (?:value|size))?\b|\baov\b/],
  ["net_sales", /\bnet (?:sales|revenue|takings)\b|\bnet\b/],
  ["units_received", /\b(?:units|items|pieces|stock|inventory) received\b|\breceiving\b|\breceipts?\b/],
  ["units_sold", /\b(?:units|items|pieces) sold\b|\bunits\b/],
  ["abandoned_checkout_value", /\b(?:value|worth|total|dollars?) of abandoned (?:checkouts?|carts?)\b|\babandoned (?:checkout|cart) (?:value|worth|dollars|revenue)\b/],
  ["abandoned_checkouts", /\babandoned (?:checkouts?|carts?)\b/],
  ["stock_adjusted", /\b(?:stock|inventory) adjust(?:ments?|ed)\b|\badjustments?\b|\bshrinkage\b/],
  ["listings", /\b(?:online |website |web |store )?listings?\b|\blisted (?:products|pieces|items)\b/],
  ["stock_on_hand", /\b(?:stock|inventory)(?: on hand| levels?| counts?)?\b|\bon hand\b/],
  ["custom_order_quotes", /\bcustom (?:order )?quotes?\b/],
  ["custom_orders", /\bcustom (?:orders?|pieces|jobs|work)\b|\bcommissions\b/],
  ["open_repairs", /\bopen repairs?\b|\brepairs? (?:open|in progress|outstanding|backlog)\b|\brepair backlog\b/],
  ["repairs_ready", /\brepairs? (?:ready|finished|completed|done)\b|\b(?:ready|finished|completed) repairs?\b/],
  ["repair_estimates", /\brepair (?:estimates?|value|revenue)\b/],
  ["repairs_received", /\brepair tickets?\b|\brepairs?\b/],
  ["qc_failures", /\b(?:qc|quality control|quality check) (?:failures?|fails|failed)\b|\bfailed (?:qc|quality checks?)\b|\brework\b/],
  ["bench_labor_minutes", /\bbench labou?r\b|\b(?:bench|labou?r) (?:minutes|hours|time)\b|\blabou?r\b/],
  ["bench_jobs_opened", /\bbench jobs?\b|\bjobs? opened\b|\bbench\b/],
  ["payout_count", /\b(?:number of|how many|count of) (?:payouts|pay outs|deposits|settlements)\b/],
  ["payouts", /\bpay ?outs?\b|\bdeposits?\b|\bsettlements?\b/],
  ["missed_calls", /\bmissed calls?\b/],
  ["calls", /\b(?:phone )?calls?\b/],
  ["messages", /\b(?:messages?|texts?|emails?|chats?)\b/],
  ["refund_count", /\b(?:number of|how many|count of) (?:refunds|returns)\b/],
  ["refunds", /\b(?:refunds?|refunded|returns?|returned)\b/],
  ["sales_count", /\b(?:number of|how many|count of) (?:sales|orders|transactions)\b|\btransactions\b|\b(?:sales|order) count\b/],
  ["gross_sales", /\b(?:gross )?(?:sales|revenue|takings|turnover)\b|\bsold\b|\borders\b|\bgross\b/],
];

/** "by channel", "per sku", "split by status": the dimension a view is split by. */
const DIMENSION_WORDS = /\b(?:by|per|for each|split by|broken down by|across) (channels?|systems?|sources?|connectors?|integrations?|skus?|items?|products?|categor(?:y|ies)|status(?:es)?|stages?|jewel(?:l)?ers?|reasons?|metals?|directions?)\b/;
const DIMENSION_OF: Readonly<Record<string, ViewDimension>> = {
  channel: "channel",
  channels: "channel",
  system: "system",
  systems: "system",
  source: "system",
  sources: "system",
  connector: "system",
  connectors: "system",
  integration: "system",
  integrations: "system",
  sku: "sku",
  skus: "sku",
  item: "sku",
  items: "sku",
  product: "sku",
  products: "sku",
  category: "category",
  categories: "category",
  status: "status",
  statuses: "status",
  stage: "stage",
  stages: "stage",
  jeweler: "jeweler",
  jewelers: "jeweler",
  jeweller: "jeweler",
  jewellers: "jeweler",
  reason: "reason",
  reasons: "reason",
  metal: "metal",
  metals: "metal",
  direction: "direction",
  directions: "direction",
};

const GRAIN_WORDS = /\b(?:by|per|each) (day|week|month)\b|\b(daily|weekly|monthly)\b/;
const GRAIN_OF: Readonly<Record<string, ViewGrain>> = { day: "day", daily: "day", week: "week", weekly: "week", month: "month", monthly: "month" };
const OVER_TIME = /\b(?:over time|trend|trends|trending)\b/;

const CHART_WORDS: readonly [ViewChart, RegExp][] = [
  ["pie", /\bpie\b/],
  ["stacked_bar", /\bstacked\b/],
  ["line", /\bline (?:chart|graph)\b/],
  ["bar", /\bbar (?:chart|graph)\b|\bbars\b/],
  ["table", /\b(?:table|list|spreadsheet)\b/],
  ["number", /\b(?:single number|kpi|scorecard|just the total)\b/],
];

/** Channel words, for sales: "online sales", "in store", "trunk shows". */
const CHANNEL_WORDS: readonly [string, RegExp][] = [
  ["online", /\bonline\b|\bwebsite\b|\becommerce\b/],
  ["store", /\bin[ -]store\b|\bat the counter\b|\bwalk[ -]ins?\b/],
  ["phone", /\bphone (?:sales|orders)\b|\bover the phone\b/],
  ["event", /\btrunk shows?\b|\bat events?\b/],
];

/** Integration names and ids as they'd be written in a question, longest first so "google business profile" wins over "google". */
const SYSTEM_NAMES: readonly [string, string][] = INTEGRATIONS.flatMap((i): [string, string][] => {
  const name = normalizeQuestion(i.name.split(" (")[0]!);
  const id = i.id.replace(/_/g, " ");
  return name === id ? [[name, i.id]] : [[name, i.id], [id, i.id]];
}).sort((a, b) => b[0].length - a[0].length);

/** "from Shopify", "on Square", "in Lightspeed": a system the view keeps. Word by word, with no pattern built from input. */
function systemsNamed(text: string): string[] {
  const words = text.split(" ");
  const found: string[] = [];
  for (let i = 0; i < words.length - 1; i++) {
    if (!["from", "on", "in", "via", "through", "at"].includes(words[i]!)) continue;
    const rest = ` ${words.slice(i + 1).join(" ")} `;
    const hit = SYSTEM_NAMES.find(([name]) => rest.startsWith(` ${name} `));
    if (hit && !found.includes(hit[1])) found.push(hit[1]);
  }
  return found;
}

/** Blanks a match so later, more general words can't read it again. */
const blank = (text: string, m: RegExpExecArray) => `${text.slice(0, m.index)}${" ".repeat(m[0].length)}${text.slice(m.index + m[0].length)}`;

/** The grain a view over time gets when the question doesn't name one: days up to a month, weeks up to four months, then months. */
function autoGrain(days: number): ViewGrain {
  if (days <= 31) return "day";
  if (days <= 120) return "week";
  return "month";
}

const DEFAULT_PERIOD: ViewPeriodSpec = { kind: "relative", name: "last_n_days", days: 30 };

/** A view from a question, or why one can't be built. Pure; matches words only. */
export function parseViewQuestion(question: string, clock: AskClock): ViewParse {
  if (!isTimeZone(clock.timeZone)) throw new RangeError("timeZone must be an IANA time zone, such as America/New_York");
  let text = normalizeQuestion(question.slice(0, ASK_MAX_QUESTION_CHARS));
  const notes: string[] = [];

  // The period, read as ask reads it.
  const read = periodOf(text, clock);
  if (read && "problem" in read) return { status: "unclear", problem: `I couldn't read the period: ${read.problem}` };

  // Split, grain and chart words come out first, so "by item" isn't read as a measure.
  let dimension: ViewDimension | undefined;
  const dm = DIMENSION_WORDS.exec(text);
  if (dm) {
    dimension = DIMENSION_OF[dm[1]!];
    text = blank(text, dm);
  }
  let grain: ViewGrain | undefined;
  const gm = GRAIN_WORDS.exec(text);
  if (gm) {
    grain = GRAIN_OF[gm[1] ?? gm[2]!];
    text = blank(text, gm);
  }
  const overTime = OVER_TIME.test(text);
  let chart: ViewChart | undefined;
  for (const [kind, words] of CHART_WORDS) {
    const m = words.exec(text);
    if (m) {
      chart = kind;
      text = blank(text, m);
      break;
    }
  }
  const systems = systemsNamed(text);
  const channels: string[] = [];
  for (const [channel, words] of CHANNEL_WORDS) {
    const m = words.exec(text);
    if (m) {
      channels.push(channel);
      text = blank(text, m);
    }
  }

  // The measures, in the order the question names them.
  const found: { id: string; at: number }[] = [];
  for (const [id, words] of MEASURE_WORDS) {
    const m = words.exec(text);
    if (!m) continue;
    if (!found.some((f) => f.id === id)) found.push({ id, at: m.index });
    text = blank(text, m);
  }
  if (!found.length) {
    return {
      status: "unsupported",
      problem: `I couldn't tell what to show. A view can show ${VIEW_MEASURES.map((m) => m.label.toLowerCase()).join(", ")}; try questions like ${VIEW_EXAMPLES.map((e) => `"${e}"`).join(", ")}.`,
    };
  }
  const measures = found.sort((a, b) => a.at - b.at).map((f) => f.id).slice(0, 4);
  if (found.length > 4) notes.push("A view shows at most four measures; the first four named are shown.");
  const catalog = measures.map((id) => measureById(id)!);
  const snapshot = catalog.some((m) => m.kind === "snapshot");

  // The period: relative stays relative; with none named, the last 30 days (or today, for stock on hand and open repairs).
  let period: ViewPeriodSpec;
  if (read) period = relativePeriodOf(read.label) ?? { kind: "fixed", from: read.fromDay, to: read.toDay };
  else {
    period = snapshot ? { kind: "relative", name: "today" } : DEFAULT_PERIOD;
    notes.push(snapshot ? "No period was named, so this is as of today." : "No period was named, so this covers the last 30 days.");
  }
  const days = read?.days ?? (snapshot ? 1 : 30);
  if (!grain && overTime && !snapshot) grain = autoGrain(days);
  if (!grain) grain = chart === "line" || chart === "stacked_bar" ? autoGrain(days) : "total";

  const filters: NonNullable<ViewSpec["filters"]> = [];
  if (channels.length) {
    if (catalog.every((m) => m.dimensions.includes("channel"))) filters.push({ dimension: "channel", values: channels });
    else notes.push(`${channels.join(" and ")} names a sales channel, which ${catalog.find((m) => !m.dimensions.includes("channel"))!.label.toLowerCase()} doesn't have, so it was left out.`);
  }
  if (systems.length) filters.push({ dimension: "system", values: systems });

  if (!chart) {
    if (grain !== "total") chart = dimension && measures.length === 1 ? "stacked_bar" : "line";
    else chart = dimension ? "bar" : "number";
  }
  const spec: ViewSpec = {
    version: VIEW_SPEC_VERSION,
    title: titleOf(measures, dimension, grain, period),
    measures,
    ...(dimension ? { dimension } : {}),
    ...(filters.length ? { filters } : {}),
    period,
    grain,
    chart,
  };
  const problems = specProblems(spec);
  if (problems.length) return { status: "unsupported", problem: `That view can't be built: ${problems.join("; ")}.` };
  return { status: "built", spec, notes };
}

/** "Gross sales and refunds by channel, by week, last 30 days". */
export function titleOf(measures: readonly string[], dimension: ViewDimension | undefined, grain: ViewGrain, period: ViewPeriodSpec): string {
  const labels = measures.map((id, i) => (i === 0 ? measureById(id)!.label : measureById(id)!.label.toLowerCase()));
  const named = labels.length > 1 ? `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}` : labels[0]!;
  return `${named}${dimension ? ` by ${dimension}` : ""}${grain !== "total" ? `, by ${grain}` : ""}, ${periodWords(period)}`.slice(0, 120);
}
