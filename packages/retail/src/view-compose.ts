import { CLAUDE_REASONER_MODEL, ClaudeTimeoutError, type ClaudeClient, type ModelUsage } from "@karatos/core";
import { ASK_MAX_QUESTION_CHARS, normalizeQuestion, type AskClock } from "./ask.js";
import { localDay } from "./brief.js";
import { titleOf } from "./view-parse.js";
import {
  validateViewSpec,
  VIEW_CHARTS,
  VIEW_DIMENSIONS,
  VIEW_GRAINS,
  VIEW_MAX_MEASURES,
  VIEW_MEASURE_IDS,
  VIEW_MEASURES,
  VIEW_RELATIVE_PERIODS,
  VIEW_SPEC_VERSION,
  type ViewDimension,
  type ViewSpec,
} from "./views.js";

/**
 * Building a view with Claude, for questions the word matcher can't read.
 * Off unless the instance turned the Claude reasoner on.
 *
 * - Claude sees the question and the catalog of measures, never the store's
 *   data. Emails and long runs of digits (phone and card numbers) are taken
 *   out of the question before it is sent.
 * - Its only output is a spec in a fixed JSON schema: measures by id from
 *   the catalog, a dimension, a filter, a period, a grain and a chart. Never
 *   SQL, code or a figure. The spec is then checked exactly as one sent by
 *   hand is (validateViewSpec), and against the organization's data.
 * - The model gets no tools. A time-out, an error, a refusal or output that
 *   doesn't fit is reported as "couldn't build a view", never guessed at.
 */

/** Changes whenever the instructions or the output schema change. */
export const VIEW_PROMPT_VERSION = "claude-views-v1";
export const VIEW_COMPOSE_MAX_OUTPUT_TOKENS = 2_000;
export const DEFAULT_VIEW_COMPOSE_TIMEOUT_MS = 30_000;

/** The question with emails and phone or card numbers taken out, word by word, then normalized as ask reads it. */
export function redactQuestion(question: string): string {
  const words = question.slice(0, ASK_MAX_QUESTION_CHARS).split(/\s+/).filter(Boolean);
  const safe = words.map((w) => {
    if (w.includes("@")) return "[redacted]";
    const digits = (w.match(/\d/g) ?? []).length;
    if (digits >= 7 && !/^\d{4}-\d{2}-\d{2}[.,?!]?$/.test(w)) return "[redacted]";
    return w;
  });
  return normalizeQuestion(safe.join(" ")).replace(/\bredacted\b/g, "[redacted]");
}

const catalogText = VIEW_MEASURES.map((m) => `- ${m.id} (${m.unit}, ${m.kind}): ${m.label}, ${m.about}. Split or filter by: ${m.dimensions.join(", ")}.`).join("\n");

export const VIEW_SYSTEM_PROMPT = `You turn a jewelry business owner's request for a chart or figure into a view spec for their dashboard. You never see their data and never compute numbers; you only choose from the catalog below.

Measures (id, unit, flow or snapshot: what it is):
${catalogText}

Rules:
- measures: one to ${VIEW_MAX_MEASURES} ids from the catalog. If nothing in the catalog fits the request, set answerable to false and say in reason, in one sentence, what the catalog can show instead.
- dimension: what to split by, or "none". Every measure must list it.
- filterDimension and filterValues: keep only some values of one dimension (for example system with ["shopify"], or channel with ["online"]), or "none" and [].  Systems are integration ids in lowercase with underscores. Channels are store, online, phone and event.
- period: one of ${VIEW_RELATIVE_PERIODS.join(", ")}, or "fixed" with from and to as YYYY-MM-DD. Prefer a relative period so a saved view moves with the calendar. days is the number of days for last_n_days and 0 otherwise. from and to are empty strings unless period is fixed. With no period asked for, use last_n_days with 30.
- grain: total, day, week or month. Snapshot measures take total.
- chart: number (grain total, no dimension), line (over time), bar (a dimension or over time), stacked_bar (a dimension and over time), pie (one measure, a dimension, grain total) or table.
- title: a short title in plain words.`;

export const VIEW_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["answerable", "reason", "title", "measures", "dimension", "filterDimension", "filterValues", "period", "days", "from", "to", "grain", "chart"],
  properties: {
    answerable: { type: "boolean" },
    reason: { type: "string" },
    title: { type: "string" },
    measures: { type: "array", items: { type: "string", enum: [...VIEW_MEASURE_IDS] } },
    dimension: { type: "string", enum: [...VIEW_DIMENSIONS, "none"] },
    filterDimension: { type: "string", enum: [...VIEW_DIMENSIONS, "none"] },
    filterValues: { type: "array", items: { type: "string" } },
    period: { type: "string", enum: [...VIEW_RELATIVE_PERIODS, "fixed"] },
    days: { type: "integer" },
    from: { type: "string" },
    to: { type: "string" },
    grain: { type: "string", enum: [...VIEW_GRAINS] },
    chart: { type: "string", enum: [...VIEW_CHARTS] },
  },
};

export type ViewCompose =
  | { status: "built"; spec: ViewSpec; model: string; usage: ModelUsage }
  | { status: "declined"; reason: string; model: string; usage: ModelUsage }
  | { status: "failed"; reason: string };

export interface ClaudeViewComposerOptions {
  client: ClaudeClient;
  model?: string;
  timeoutMs?: number;
}

const ERROR_NAME = /^[A-Za-z][A-Za-z0-9_.]{0,63}$/;

/** The model's answer as a spec, before it is checked. Unknown shapes become null. */
function specFrom(raw: unknown): { answerable: false; reason: string } | { answerable: true; spec: unknown } | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (o.answerable === false) return { answerable: false, reason: typeof o.reason === "string" && o.reason.trim() ? o.reason.trim().slice(0, 300) : "the catalog has nothing for that" };
  if (o.answerable !== true || !Array.isArray(o.measures)) return null;
  const period =
    o.period === "fixed"
      ? { kind: "fixed", from: o.from, to: o.to }
      : o.period === "last_n_days"
        ? { kind: "relative", name: o.period, days: o.days }
        : { kind: "relative", name: o.period };
  const dimension = o.dimension !== "none" ? o.dimension : undefined;
  const filter = o.filterDimension !== "none" && Array.isArray(o.filterValues) && o.filterValues.length ? [{ dimension: o.filterDimension, values: o.filterValues }] : undefined;
  const title = typeof o.title === "string" && o.title.trim() ? o.title.trim().slice(0, 120) : null;
  const spec: Record<string, unknown> = {
    version: VIEW_SPEC_VERSION,
    title: title ?? "",
    measures: o.measures,
    ...(dimension !== undefined ? { dimension } : {}),
    ...(filter ? { filters: filter } : {}),
    period,
    grain: o.grain,
    chart: o.chart,
  };
  if (!title && o.measures.every((m) => typeof m === "string" && VIEW_MEASURE_IDS.includes(m)) && o.grain && typeof o.grain === "string") {
    spec.title = titleOf(o.measures as string[], dimension as ViewDimension | undefined, o.grain as ViewSpec["grain"], period as ViewSpec["period"]);
  }
  return { answerable: true, spec };
}

export class ClaudeViewComposer {
  readonly model: string;
  private readonly timeoutMs: number;

  constructor(private readonly options: ClaudeViewComposerOptions) {
    this.model = options.model ?? CLAUDE_REASONER_MODEL;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_VIEW_COMPOSE_TIMEOUT_MS;
    if (!(this.timeoutMs > 0) || !Number.isFinite(this.timeoutMs)) throw new RangeError("the time-out must be a positive number of milliseconds");
  }

  async compose(question: string, clock: AskClock): Promise<ViewCompose> {
    const today = localDay(clock.now.getTime(), clock.timeZone);
    const request = {
      model: this.model,
      system: VIEW_SYSTEM_PROMPT,
      user: `Today is ${today} on the store's calendar. The request: ${redactQuestion(question)}`,
      maxOutputTokens: VIEW_COMPOSE_MAX_OUTPUT_TOKENS,
      schema: VIEW_OUTPUT_SCHEMA,
      timeoutMs: this.timeoutMs,
    };
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new ClaudeTimeoutError());
      }, this.timeoutMs);
    });
    let response;
    try {
      response = await Promise.race([this.options.client(request, { signal: controller.signal }), timeout]);
    } catch (error) {
      if (error instanceof ClaudeTimeoutError) return { status: "failed", reason: "Claude didn't answer in time" };
      const name = error instanceof Error && ERROR_NAME.test(error.name) ? error.name : "UnknownError";
      return { status: "failed", reason: `Claude couldn't be reached (${name})` };
    } finally {
      clearTimeout(timer);
    }
    const meta = { model: response.model || this.model, usage: { ...response.usage } };
    if (response.stopReason === "refusal") return { status: "failed", reason: "Claude declined to build a view for that request" };
    if (response.stopReason === "max_tokens") return { status: "failed", reason: "Claude's answer was cut off" };
    let raw: unknown;
    try {
      raw = JSON.parse(response.text);
    } catch {
      return { status: "failed", reason: "Claude's answer wasn't a view spec" };
    }
    const read = specFrom(raw);
    if (!read) return { status: "failed", reason: "Claude's answer wasn't a view spec" };
    if (!read.answerable) return { status: "declined", reason: read.reason, ...meta };
    const checked = validateViewSpec(read.spec);
    if (!checked.ok) return { status: "failed", reason: `Claude's view didn't pass the checks: ${checked.problems.join("; ")}` };
    return { status: "built", spec: checked.spec, ...meta };
  }
}
