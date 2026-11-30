import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  MAX_DASHBOARD_NAME_CHARS,
  MAX_DASHBOARD_VIEWS,
  MAX_DASHBOARDS,
  type ClaudeClient,
  type Dashboard,
  type DashboardStore,
  type DashboardView,
  type DashboardViewResult,
  type MemoryStore,
  type StoredEvent,
} from "@karatos/core";
import {
  ASK_MAX_QUESTION_CHARS,
  ClaudeViewComposer,
  evaluateView,
  integrationsFeeding,
  parseViewQuestion,
  resolveViewPeriod,
  validateViewSpec,
  viewProblems,
  viewReads,
  VIEW_EXAMPLES,
  VIEW_MAX_EVENTS,
  VIEW_MEASURES,
  type ViewProblem,
  type ViewResult,
  type ViewSpec,
} from "@karatos/retail";
import { anthropicClaudeClient, type InstanceClaudeSettings } from "./claude.js";
import { HttpError, idFrom, issuesOf, readJson } from "./http.js";
import type { BrainAppOptions, Handler, RouteAccess } from "./app.js";
import type { SyncRunOutcome } from "./sync.js";

/**
 * Self-serve dashboards over HTTP: building a view from a question, checking
 * any view against what the organization's data can answer, working it out,
 * and saving dashboards whose results are refreshed after every sync round
 * that brings new events. Every route needs the instance key. Read-only:
 * views read events the instance has already synced and nothing here writes
 * to a vendor's system. See docs/dashboards.md.
 */

export interface BrainDashboardOptions {
  store: DashboardStore;
  /** Department ids turned on for the instance; a view of another department's measure is answered "turned off". */
  departments: readonly string[];
  /** Builds a view with Claude when the word matcher can't read a question. Absent: words only. */
  composer?: Pick<ClaudeViewComposer, "compose"> | null;
  now?: () => Date;
  newId?: () => string;
  log?: (line: string) => void;
}

/** The largest body a dashboards route reads. */
export const DASHBOARD_MAX_BODY_BYTES = 64_000;

const Question = z.string().trim().min(1).max(ASK_MAX_QUESTION_CHARS);
const ViewInput = z.union([z.object({ question: Question }).strict(), z.object({ spec: z.unknown() }).strict()]);
const CreateBody = z
  .object({
    name: z.string().trim().min(1).max(MAX_DASHBOARD_NAME_CHARS),
    views: z.array(ViewInput).min(1).max(MAX_DASHBOARD_VIEWS),
  })
  .strict();
const UpdateBody = z
  .object({
    name: z.string().trim().min(1).max(MAX_DASHBOARD_NAME_CHARS).optional(),
    /** The whole list of views, as on create. A view sent with its id keeps it. */
    views: z.array(z.union([ViewInput, z.object({ id: z.string().min(1).max(100) }).strict()])).min(1).max(MAX_DASHBOARD_VIEWS).optional(),
    /** The version the change was made against; a dashboard changed since answers 409. */
    version: z.number().int().min(1).optional(),
  })
  .strict()
  .refine((b) => b.name !== undefined || b.views !== undefined, "send a name, views or both");

/** A view as built for the caller, before it is saved. */
export interface BuiltView {
  spec: ViewSpec;
  source: DashboardView["source"];
  question?: string;
  notes: string[];
  /** For a view Claude built: the model and what it spent. */
  model?: { name: string; inputTokens: number; outputTokens: number };
}

/** A view worked out: its figures, or why the organization's data can't answer it. */
export type ViewOutcome = { status: "ok"; result: ViewResult } | { status: "unanswerable"; problems: ViewProblem[] } | { status: "failed"; error: string };

const errorName = (error: unknown) => (error instanceof Error && /^[A-Za-z][A-Za-z0-9_.]{0,63}$/.test(error.name) ? error.name : "UnknownError");

export function createDashboardService(options: BrainDashboardOptions & { memory: MemoryStore; organizationId: string; timeZone: string }) {
  const { store, memory, organizationId, timeZone } = options;
  const now = options.now ?? (() => new Date());
  const newId = options.newId ?? (() => `dash_${randomUUID()}`);
  const log = options.log ?? ((line: string) => console.log(line));

  /** Builds a view from a question: the word matcher first, then Claude when it is on. A 422 says why none could be built. */
  async function build(question: string): Promise<BuiltView> {
    const clock = { now: now(), timeZone };
    const parsed = parseViewQuestion(question, clock);
    if (parsed.status === "built") return { spec: parsed.spec, source: "rules", question, notes: parsed.notes };
    if (parsed.status === "unclear" || !options.composer) throw new HttpError(422, parsed.problem, { examples: VIEW_EXAMPLES });
    const composed = await options.composer.compose(question, clock);
    if (composed.status === "built") {
      return {
        spec: composed.spec,
        source: "claude",
        question,
        notes: ["Built by Claude from the question and the catalog of measures; it saw no data, and the view was checked like any other."],
        model: { name: composed.model, inputTokens: composed.usage.inputTokens, outputTokens: composed.usage.outputTokens },
      };
    }
    const reason = composed.status === "declined" ? `Claude found nothing in the catalog for it: ${composed.reason}` : composed.reason;
    throw new HttpError(422, `${parsed.problem} ${reason}.`, { examples: VIEW_EXAMPLES });
  }

  /** A spec sent by hand, checked as any other, or a 400 listing what is wrong with it. */
  function checked(spec: unknown): ViewSpec {
    const check = validateViewSpec(spec);
    if (!check.ok) throw new HttpError(400, "the view spec isn't valid", check.problems.map((message) => ({ message })));
    return check.spec;
  }

  /** Works a view out from the store, or says why the data can't answer it. Never throws. */
  async function evaluate(spec: ViewSpec): Promise<ViewOutcome> {
    try {
      const at = now();
      const period = resolveViewPeriod(spec.period, { now: at, timeZone });
      if ("problem" in period) return { status: "unanswerable", problems: [{ measure: "period", code: "period", message: `the period can't be read: ${period.problem}` }] };
      // What has synced for each measure, up to the end of the day under way: an event dated later is left out.
      const end = new Date(at.getTime() + 86_400_000).toISOString();
      const latest: Record<string, StoredEvent | null> = {};
      await Promise.all(spec.measures.map(async (id) => (latest[id] = await memory.latestEventBefore(organizationId, VIEW_MEASURES.find((m) => m.id === id)!.eventTypes, end))));
      const problems = viewProblems(spec, { departments: options.departments, latest });
      if (problems.length) return { status: "unanswerable", problems };
      // Each distinct read once, even when two measures share it.
      const reads = viewReads(spec, period);
      const cache = new Map<string, Promise<StoredEvent[]>>();
      const events: Record<string, { events: StoredEvent[]; truncated: boolean }> = {};
      for (const read of reads) {
        const key = `${read.types.join(",")}|${read.from}|${read.to}`;
        if (!cache.has(key)) cache.set(key, memory.eventsBetween(organizationId, read.types, read.from, read.to, VIEW_MAX_EVENTS + 1));
        const found = await cache.get(key)!;
        events[read.measure] = { events: found.slice(0, VIEW_MAX_EVENTS), truncated: found.length > VIEW_MAX_EVENTS };
      }
      return { status: "ok", result: evaluateView(spec, period, { timeZone, generatedAt: at.toISOString(), events }) };
    } catch (error) {
      log(`dashboards: a view couldn't be worked out (${errorName(error)})`);
      return { status: "failed", error: `the view couldn't be worked out (${errorName(error)})` };
    }
  }

  const toResult = (viewId: string, outcome: ViewOutcome): DashboardViewResult =>
    outcome.status === "ok"
      ? { viewId, status: "ok", result: outcome.result as unknown as Record<string, unknown> }
      : outcome.status === "unanswerable"
        ? { viewId, status: "unanswerable", problems: outcome.problems }
        : { viewId, status: "failed", error: outcome.error };

  /** Works out every view of a dashboard and saves the results, unless it changed meanwhile. */
  async function refreshOne(dashboard: Dashboard): Promise<Dashboard> {
    const results: DashboardViewResult[] = [];
    for (const view of dashboard.views) results.push(toResult(view.id, await evaluate(view.spec as ViewSpec)));
    const refreshedAt = now().toISOString();
    const saved = await store.saveResults(organizationId, dashboard.id, dashboard.version, results, refreshedAt);
    // Changed meanwhile: whoever changed it worked out its own results.
    if (!saved) return (await store.get(organizationId, dashboard.id)) ?? dashboard;
    return { ...dashboard, results, refreshedAt, refreshedVersion: dashboard.version };
  }

  /** The views a create or update sends, built and checked, all before anything is saved. */
  async function viewsFrom(inputs: readonly (z.infer<typeof ViewInput> | { id: string })[], existing: readonly DashboardView[] = []): Promise<DashboardView[]> {
    const out: DashboardView[] = [];
    for (const [i, input] of inputs.entries()) {
      if ("id" in input) {
        const kept = existing.find((v) => v.id === input.id);
        if (!kept) throw new HttpError(400, `views.${i}: this dashboard has no view ${input.id}`);
        if (out.some((v) => v.id === kept.id)) throw new HttpError(400, `views.${i}: view ${input.id} is listed twice`);
        out.push(kept);
        continue;
      }
      try {
        if ("question" in input) {
          const built = await build(input.question);
          out.push({ id: `view_${randomUUID()}`, spec: built.spec as unknown as Record<string, unknown>, question: input.question, source: built.source });
        } else {
          out.push({ id: `view_${randomUUID()}`, spec: checked(input.spec) as unknown as Record<string, unknown>, source: "spec" });
        }
      } catch (error) {
        if (error instanceof HttpError) throw new HttpError(error.status, `views.${i}: ${error.message}`, error.details);
        throw error;
      }
    }
    return out;
  }

  return {
    build,
    checked,
    evaluate,
    /** A question as a view and its figures, nothing saved. */
    async preview(question: string) {
      const view = await build(question);
      return { view, outcome: await evaluate(view.spec) };
    },
    /** The catalog of measures, each with whether this organization's data can answer it now. */
    async catalog() {
      const end = new Date(now().getTime() + 86_400_000).toISOString();
      const measures = await Promise.all(
        VIEW_MEASURES.map(async (m) => {
          const on = options.departments.includes(m.department);
          const latest = on ? await memory.latestEventBefore(organizationId, m.eventTypes, end) : null;
          return {
            id: m.id,
            label: m.label,
            unit: m.unit,
            kind: m.kind,
            department: m.department,
            dimensions: m.dimensions,
            about: m.about,
            available: on && latest !== null,
            ...(on ? {} : { unavailable: "department_off" }),
            ...(on && !latest ? { unavailable: "no_data", connect: integrationsFeeding(m.department) } : {}),
            latestEventAt: latest?.occurredAt ?? null,
          };
        }),
      );
      return { measures, examples: VIEW_EXAMPLES, claude: Boolean(options.composer) };
    },
    async create(name: string, inputs: readonly z.infer<typeof ViewInput>[]): Promise<Dashboard> {
      const views = await viewsFrom(inputs);
      const at = now().toISOString();
      const dashboard: Dashboard = { id: newId(), organizationId, name, views, createdAt: at, updatedAt: at, version: 1, refreshedAt: null, refreshedVersion: null, results: [] };
      if (!(await store.insert(dashboard, MAX_DASHBOARDS))) throw new HttpError(409, `an organization keeps at most ${MAX_DASHBOARDS} dashboards; delete one first`);
      return refreshOne(dashboard);
    },
    list: (limit: number) => store.list(organizationId, limit),
    async get(id: string): Promise<Dashboard> {
      const found = await store.get(organizationId, id);
      if (!found) throw new HttpError(404, "dashboard not found");
      return found;
    },
    async update(id: string, change: z.infer<typeof UpdateBody>): Promise<Dashboard> {
      const current = await store.get(organizationId, id);
      if (!current) throw new HttpError(404, "dashboard not found");
      if (change.version !== undefined && change.version !== current.version) throw new HttpError(409, `the dashboard changed since version ${change.version}; it is at version ${current.version}`);
      const views = change.views ? await viewsFrom(change.views, current.views) : current.views;
      const updated = await store.update(organizationId, id, current.version, { name: change.name ?? current.name, views, updatedAt: now().toISOString() });
      if (!updated) throw new HttpError(409, "the dashboard changed while this change was made; read it again and retry");
      return refreshOne(updated);
    },
    async remove(id: string): Promise<void> {
      if (!(await store.delete(organizationId, id))) throw new HttpError(404, "dashboard not found");
    },
    async refresh(id: string): Promise<Dashboard> {
      const found = await store.get(organizationId, id);
      if (!found) throw new HttpError(404, "dashboard not found");
      return refreshOne(found);
    },
    /** Every saved dashboard, one at a time. A dashboard that fails is logged and the rest go on. */
    async refreshAll(): Promise<{ dashboards: number; failed: number }> {
      let failed = 0;
      const all = await store.list(organizationId, MAX_DASHBOARDS);
      for (const dashboard of all) {
        try {
          await refreshOne(dashboard);
        } catch (error) {
          failed++;
          log(`dashboards: ${dashboard.id} couldn't be refreshed (${errorName(error)})`);
        }
      }
      return { dashboards: all.length, failed };
    },
  };
}

export type DashboardService = ReturnType<typeof createDashboardService>;

/** A dashboard as the API returns it: each view beside its last result. */
export function dashboardView(d: Dashboard) {
  const byView = new Map(d.results.map((r) => [r.viewId, r]));
  return {
    id: d.id,
    name: d.name,
    version: d.version,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
    refreshedAt: d.refreshedAt,
    /** True when the views changed after the results were worked out. */
    stale: d.refreshedVersion !== d.version,
    views: d.views.map((v) => {
      const r = byView.get(v.id);
      return {
        id: v.id,
        spec: v.spec,
        source: v.source,
        ...(v.question !== undefined ? { question: v.question } : {}),
        status: r?.status ?? "pending",
        ...(r?.result ? { result: r.result } : {}),
        ...(r?.problems ? { problems: r.problems } : {}),
        ...(r?.error ? { error: r.error } : {}),
      };
    }),
  };
}

const summary = (d: Dashboard) => ({
  id: d.id,
  name: d.name,
  version: d.version,
  views: d.views.length,
  updatedAt: d.updatedAt,
  refreshedAt: d.refreshedAt,
  failedViews: d.results.filter((r) => r.status !== "ok").length,
});

/** A view outcome as a response body: 200 with the figures, or 422 with why the data can't answer it. */
function outcomeBody(view: BuiltView | { spec: ViewSpec }, outcome: ViewOutcome): [number, unknown] {
  if (outcome.status === "ok") return [200, { view, result: outcome.result }];
  if (outcome.status === "unanswerable") {
    return [422, { error: `this organization's data can't answer that view yet: ${outcome.problems.map((p) => p.message).join("; ")}`, view, problems: outcome.problems }];
  }
  return [500, { error: outcome.error, view }];
}

export function dashboardRoutes(options: BrainAppOptions, maxBody: number, timeZone: () => string): [string, RegExp, Handler, RouteAccess?][] {
  const limit = Math.min(maxBody, DASHBOARD_MAX_BODY_BYTES);
  let service: DashboardService | null = null;
  const dashboards = (): DashboardService => {
    if (!options.dashboards) throw new HttpError(503, "dashboards aren't set up on this instance");
    service ??= createDashboardService({ ...options.dashboards, memory: options.memory, organizationId: options.organizationId, timeZone: timeZone(), ...(options.brief?.now && !options.dashboards.now ? { now: options.brief.now } : {}) });
    return service;
  };
  const body = async <T>(req: Parameters<Handler>[0], schema: z.ZodType<T>, what: string): Promise<T> => {
    const parsed = schema.safeParse(await readJson(req, limit));
    if (!parsed.success) throw new HttpError(400, `invalid ${what}`, issuesOf(parsed.error));
    return parsed.data;
  };
  return [
    ["GET", /^\/v1\/views\/catalog$/, async () => [200, await dashboards().catalog()]],
    [
      "POST",
      /^\/v1\/views$/,
      async (req) => {
        const { question } = await body(req, z.object({ question: Question }).strict(), "request: send {\"question\": \"gross sales by channel this month\"}");
        const { view, outcome } = await dashboards().preview(question);
        return outcomeBody(view, outcome);
      },
    ],
    [
      "POST",
      /^\/v1\/views\/evaluate$/,
      async (req) => {
        const { spec: raw } = await body(req, z.object({ spec: z.unknown() }).strict(), "request: send {\"spec\": {...}}");
        const service = dashboards();
        const spec = service.checked(raw);
        return outcomeBody({ spec }, await service.evaluate(spec));
      },
    ],
    [
      "GET",
      /^\/v1\/dashboards$/,
      async (_req, _params, url) => {
        const raw = url.searchParams.get("limit") ?? "50";
        const n = Number(raw);
        if (!/^\d+$/.test(raw) || n < 1 || n > MAX_DASHBOARDS) throw new HttpError(400, `limit must be a whole number from 1 to ${MAX_DASHBOARDS}`);
        return [200, { dashboards: (await dashboards().list(n)).map(summary) }];
      },
    ],
    [
      "POST",
      /^\/v1\/dashboards$/,
      async (req) => {
        const service = dashboards();
        const { name, views } = await body(req, CreateBody, "dashboard");
        return [201, { dashboard: dashboardView(await service.create(name, views)) }];
      },
    ],
    ["GET", /^\/v1\/dashboards\/([^/]+)$/, async (_req, [id]) => [200, { dashboard: dashboardView(await dashboards().get(idFrom(id!))) }]],
    [
      "PATCH",
      /^\/v1\/dashboards\/([^/]+)$/,
      async (req, [id]) => {
        const service = dashboards();
        const change = await body(req, UpdateBody, "change");
        return [200, { dashboard: dashboardView(await service.update(idFrom(id!), change)) }];
      },
    ],
    [
      "DELETE",
      /^\/v1\/dashboards\/([^/]+)$/,
      async (_req, [id]) => {
        await dashboards().remove(idFrom(id!));
        return [200, { deleted: true }];
      },
    ],
    ["POST", /^\/v1\/dashboards\/([^/]+)\/refresh$/, async (_req, [id]) => [200, { dashboard: dashboardView(await dashboards().refresh(idFrom(id!))) }]],
  ];
}

// ---------------------------------------------------------------------------
// Refreshing after each sync

export interface DashboardRefresherOptions {
  refreshAll: () => Promise<{ dashboards: number; failed: number }>;
  log?: (line: string) => void;
}

/**
 * Refreshes every saved dashboard after a sync round that brought new
 * events. Refreshes never overlap: a round that ends while one is running
 * queues one more after it, and further rounds join that one.
 */
export function createDashboardRefresher(options: DashboardRefresherOptions) {
  const log = options.log ?? ((line: string) => console.log(line));
  let running: Promise<void> | null = null;
  let queued: Promise<void> | null = null;
  let lastRefreshedAt: string | null = null;

  const run = async (): Promise<void> => {
    try {
      const { dashboards, failed } = await options.refreshAll();
      lastRefreshedAt = new Date().toISOString();
      if (dashboards) log(`dashboards: ${dashboards} refreshed${failed ? `, ${failed} failed` : ""}`);
    } catch (error) {
      log(`dashboards: refresh failed (${errorName(error)})`);
    }
  };

  function trigger(): Promise<void> {
    if (!running) {
      running = run().finally(() => {
        running = null;
      });
      return running;
    }
    queued ??= running.then(() => {
      queued = null;
      return trigger();
    });
    return queued;
  }

  return {
    trigger,
    /** After a sync round: refreshes when it brought new events, otherwise does nothing and returns null. */
    afterSync(outcomes: readonly SyncRunOutcome[]): Promise<void> | null {
      return outcomes.some((o) => (o.report?.ingested ?? 0) > 0) ? trigger() : null;
    },
    lastRefreshedAt: () => lastRefreshedAt,
  };
}

// ---------------------------------------------------------------------------
// Claude, when the instance turned it on

/**
 * The instance's Claude view composer, or null with why it is off. It is on
 * exactly when the Claude reasoner is: CLAUDE_REASONER on and ANTHROPIC_API_KEY
 * set. The key is read from env and never logged or returned.
 */
export function instanceViewComposer(
  config: InstanceClaudeSettings,
  env: Record<string, string | undefined>,
  options: { makeClient?: (apiKey: string) => ClaudeClient } = {},
): { composer: ClaudeViewComposer | null; status: string } {
  if (!config.CLAUDE_REASONER) return { composer: null, status: "dashboards: views are built from questions by their words (CLAUDE_REASONER is not on)" };
  const apiKey = env.ANTHROPIC_API_KEY?.trim();
  if (!apiKey) return { composer: null, status: "dashboards: views are built from questions by their words (ANTHROPIC_API_KEY is not set)" };
  const client = (options.makeClient ?? ((key: string) => anthropicClaudeClient({ apiKey: key })))(apiKey);
  return { composer: new ClaudeViewComposer({ client, timeoutMs: config.CLAUDE_REASONER_TIMEOUT_SECONDS * 1000 }), status: "dashboards: Claude builds a view when a question's words don't match one" };
}
