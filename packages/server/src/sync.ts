import type { BrainPipeline, Connector, MemoryStore, SyncReport } from "@karatos/core";
import { runSync } from "@karatos/core";
import { FACTORIES } from "./connectors/index.js";
import type { ConnectorStore, Env } from "./connector-factory.js";

export type { ConnectorFactory, ConnectorStore } from "./connector-factory.js";

/**
 * Runs each connector an instance has turned on, on a schedule. A connector
 * runs its historical import until that finishes once, then incremental
 * syncs. Runs never overlap, one connector failing never stops the others,
 * and every connector stays read-only: nothing here performs a write.
 *
 * A vendor's ping can ask for one connector's incremental sync early
 * (syncEarly). It runs the same read-only sync through the same per-connector
 * lock, so two syncs of one connector never overlap: a round that reaches a
 * connector already syncing waits for that run instead of starting another.
 */

/** A connector the runner can build fresh for every run, so new folders, profiles and rotated keys are picked up. */
export interface ScheduledConnector {
  id: string;
  make: () => Promise<Connector>;
}

export interface SkippedIntegration {
  id: string;
  reason: string;
}

/** Records that a connector's historical import ran to the end; afterwards it syncs incrementally. */
export const HISTORICAL_COMPLETE = "historical_complete";

/**
 * Integration ids the runner knows how to sync: one for each factory in
 * `packages/server/src/connectors/`, listed there by `npm run registry:write`.
 */
export const SYNCABLE_INTEGRATIONS = Object.keys(FACTORIES);

/**
 * The connectors to schedule: those listed in ENABLED_INTEGRATIONS that have
 * a connector and the settings it needs. Everything else is reported with a
 * reason, naming missing settings but never their values.
 */
export function scheduledConnectors(enabled: readonly string[], env: Env, store?: ConnectorStore): { connectors: ScheduledConnector[]; skipped: SkippedIntegration[] } {
  const connectors: ScheduledConnector[] = [];
  const skipped: SkippedIntegration[] = [];
  for (const id of new Set(enabled)) {
    const factory = Object.hasOwn(FACTORIES, id) ? FACTORIES[id] : undefined;
    if (!factory) {
      skipped.push({ id, reason: "no connector to sync yet" });
      continue;
    }
    const missing = factory.needs(env);
    if (missing.length) skipped.push({ id, reason: `missing ${missing.join(", ")}` });
    else connectors.push({ id, make: () => factory.make(env, store) });
  }
  return { connectors, skipped };
}

export interface SyncRunOutcome {
  id: string;
  mode: "historical" | "incremental";
  report?: SyncReport;
  /** The error's name and message only; connector errors never carry credentials. */
  error?: string;
  /** An early sync that didn't run because the historical import hasn't finished; the round runs that. */
  skipped?: true;
}

/**
 * The last run of one connector, kept in memory for the support status
 * route: when it ran, how and how it went, as counts. Never records.
 */
export interface SyncStatus {
  id: string;
  mode: SyncRunOutcome["mode"];
  outcome: "succeeded" | "failed";
  startedAt: string;
  finishedAt: string;
  report?: SyncReport;
  error?: string;
}

export interface SyncRunnerOptions {
  connectors: readonly ScheduledConnector[];
  pipeline: BrainPipeline;
  memory: MemoryStore;
  organizationId: string;
  /** Pause between the end of one round and the start of the next. */
  intervalMs: number;
  /** Told each round's outcomes once it ends, such as scheduled reasoning. Must not throw; a throw is logged and ignored. */
  afterRound?: (outcomes: readonly SyncRunOutcome[]) => void;
  log?: (line: string) => void;
  now?: () => Date;
  /** Replaced in tests. */
  sync?: typeof runSync;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

const describeError = (error: unknown) => {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : "unknown error";
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
};

export function createSyncRunner(options: SyncRunnerOptions) {
  const log = options.log ?? ((line: string) => console.log(line));
  const now = options.now ?? (() => new Date());
  const sync = options.sync ?? runSync;
  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  let timer: unknown;
  let running: Promise<SyncRunOutcome[]> | null = null;
  let stopped = true;
  const latest = new Map<string, SyncStatus>();
  /** The run of each connector in progress: the lock that keeps two runs of one connector from overlapping. */
  const inFlight = new Map<string, Promise<SyncRunOutcome>>();
  /** Connectors an early sync was asked for while they were already syncing: one more incremental run follows. */
  const again = new Set<string>();

  /** Runs one connector, or joins its run already in progress. */
  function runOne(scheduled: ScheduledConnector, early = false): Promise<SyncRunOutcome> {
    const current = inFlight.get(scheduled.id);
    if (current) return current;
    const run = record(scheduled, early).finally(() => {
      inFlight.delete(scheduled.id);
      // A ping that came in during the run may name a change the run had already read past: read once more.
      if (again.delete(scheduled.id) && !stopped) void runOne(scheduled, true);
    });
    inFlight.set(scheduled.id, run);
    return run;
  }

  async function record(scheduled: ScheduledConnector, early: boolean): Promise<SyncRunOutcome> {
    const startedAt = now().toISOString();
    const outcome = await attempt(scheduled, early);
    if (outcome.skipped) return outcome;
    latest.set(scheduled.id, {
      id: outcome.id,
      mode: outcome.mode,
      outcome: outcome.error === undefined ? "succeeded" : "failed",
      startedAt,
      finishedAt: now().toISOString(),
      ...(outcome.report ? { report: outcome.report } : {}),
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    });
    return outcome;
  }

  async function attempt(scheduled: ScheduledConnector, early: boolean): Promise<SyncRunOutcome> {
    const { memory, organizationId } = options;
    let mode: SyncRunOutcome["mode"] = early ? "incremental" : "historical";
    try {
      const connector = await scheduled.make();
      const done = await memory.getCheckpoint(organizationId, connector.source, HISTORICAL_COMPLETE);
      if (early && !done) {
        log(`sync ${scheduled.id} early: skipped, the historical import hasn't finished`);
        return { id: scheduled.id, mode: "historical", skipped: true };
      }
      mode = done ? "incremental" : "historical";
      const report = await sync({ connector, mode, pipeline: options.pipeline, memory, organizationId });
      if (mode === "historical") await memory.saveCheckpoint(organizationId, connector.source, HISTORICAL_COMPLETE, now().toISOString());
      log(`sync ${scheduled.id} ${mode}${early ? " early" : ""}: ${report.ingested} new, ${report.duplicates} duplicates, ${report.deadLettered} dead-lettered in ${report.batches} batches`);
      return { id: scheduled.id, mode, report };
    } catch (error) {
      const message = describeError(error);
      log(`sync ${scheduled.id} ${mode}${early ? " early" : ""} failed: ${message}`);
      return { id: scheduled.id, mode, error: message };
    }
  }

  /** One round over every connector, one at a time. A round already in progress is joined, never doubled. */
  function runOnce(): Promise<SyncRunOutcome[]> {
    running ??= (async () => {
      const outcomes: SyncRunOutcome[] = [];
      for (const scheduled of options.connectors) {
        let outcome = await runOne(scheduled);
        // Joined an early sync that stood aside for the historical import: run the import now.
        if (outcome.skipped) outcome = await runOne(scheduled);
        outcomes.push(outcome);
      }
      try {
        options.afterRound?.(outcomes);
      } catch (error) {
        log(`sync round follow-up failed: ${describeError(error)}`);
      }
      return outcomes;
    })().finally(() => {
      running = null;
    });
    return running;
  }

  function schedule(ms: number): void {
    if (stopped) return;
    timer = setTimer(() => {
      void runOnce().then(() => schedule(options.intervalMs));
    }, ms);
  }

  return {
    runOnce,
    /** The last finished run of each connector that has run since the instance started, in schedule order. */
    latest(): SyncStatus[] {
      return options.connectors.flatMap(({ id }) => {
        const status = latest.get(id);
        return status ? [status] : [];
      });
    },
    /**
     * One connector's incremental sync now, ahead of its round, for a vendor's ping: the same read-only sync, under
     * the same lock. While the connector is already syncing, one more run follows that one instead of overlapping
     * it. Null when the runner is stopped or the id isn't scheduled; nothing runs then.
     */
    syncEarly(id: string): Promise<SyncRunOutcome> | null {
      const scheduled = stopped ? undefined : options.connectors.find((c) => c.id === id);
      if (!scheduled) return null;
      const current = inFlight.get(id);
      if (current) {
        again.add(id);
        return current;
      }
      return runOne(scheduled, true);
    },
    /** Whether a run of this connector is in progress. */
    syncing: (id: string) => inFlight.has(id),
    /** Starts the first round right away, then one every interval after the previous round ends. */
    start(): void {
      if (!stopped || options.connectors.length === 0) return;
      stopped = false;
      schedule(0);
    },
    /** Stops scheduling and waits for a round in progress to finish. */
    async stop(): Promise<void> {
      stopped = true;
      if (timer !== undefined) clearTimer(timer);
      timer = undefined;
      again.clear();
      await running;
      await Promise.all(inFlight.values());
    },
  };
}
