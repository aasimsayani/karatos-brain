import type { Connector, SourceBatch, SyncContext, WriteAction } from "@karatos/core";
import { YextApiError, YEXT_REPORT_MAX_DAYS, yextClient, yextDayMs, type YextClient, type YextClientOptions } from "./client.js";
import { yextListingEvent, yextLocationEvent, yextMetricsEvents, yextNotReadEvent, yextPage, yextReportRows, yextReviewEvent, type YextBrainEvent, type YextContext } from "./normalize.js";

/**
 * Reads the account's locations, then the reviews Yext last updated in a
 * range of days: the last two years on the historical import, and on each
 * incremental pass the days since the last pass ended, less
 * YEXT_OVERLAP_DAYS, so a review updated late on a day a pass already read
 * is read again. Unchanged reviews are duplicates.
 *
 * Then every publisher listing, and each location's daily analytics up to
 * yesterday, a window of up to YEXT_REPORT_MAX_DAYS days a batch: two years
 * on the first read, and after that from YEXT_ANALYTICS_REVISIT_DAYS before
 * the last day read, since Yext keeps filling in recent days. Both are on by
 * default. Each needs its own access in the Yext app; when Yext answers 403
 * the stream is skipped with one undated notice the pipeline dead-letters,
 * once until it changes, and locations and reviews are never held up.
 */
/** Declared so they can be gated and audited; none runs while writes are off, and the client sends only GETs. */
export const YEXT_WRITES: WriteAction[] = [
  { integration: "yext", name: "reply_to_review", description: "Post the store's public reply to a review", kind: "append", approval: "each", dailyCap: 20 },
  { integration: "yext", name: "update_hours", description: "Change a location's opening hours on every listing Yext manages", kind: "update", approval: "each", dailyCap: 5 },
];

/** The historical import reads reviews last updated in this many days. */
export const YEXT_HISTORY_DAYS = 731;
/** An incremental pass with no earlier pass to follow reads this many days. */
export const YEXT_FIRST_PASS_DAYS = 7;
/** Each incremental pass starts this many days before the last pass ended. */
export const YEXT_OVERLAP_DAYS = 2;

/** Analytics are read again from this many days before the last day a finished pass read. */
export const YEXT_ANALYTICS_REVISIT_DAYS = 7;

export const YEXT_STEPS = ["locations", "reviews", "listings", "analytics", "done"] as const;
type Step = (typeof YEXT_STEPS)[number];
/** The streams a Yext app may lack access to without stopping the sync. */
export const YEXT_OPTIONAL_STREAMS = ["listings", "analytics"] as const;
type Optional = (typeof YEXT_OPTIONAL_STREAMS)[number];

/** Where a sync stands. Serialized as the runSync checkpoint. */
export interface YextCursor {
  pass: "historical" | "incremental";
  step: Step;
  /** The list's page token for the next page, or null for the first. */
  pageToken: string | null;
  /** The reviews' range, YYYY-MM-DD in UTC, fixed when the pass starts. */
  from: string;
  until: string;
  /** The analytics days, fixed when the pass starts; absent in a checkpoint from before analytics were read. */
  analyticsFrom?: string;
  analyticsUntil?: string;
  /** The first day of the analytics window to read next. */
  window?: string;
  /** The last analytics day a finished pass read. */
  through?: string;
  /** Streams Yext last turned down for want of access, so each is reported once until it changes. */
  denied?: Optional[];
}

export interface YextConnectorOptions extends YextClientOptions {
  now?: () => Date;
  /** Injected client, for tests; built from the other options otherwise. */
  client?: YextClient;
}

const DAY_MS = 86_400_000;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const optionalDay = (v: unknown) => v === undefined || !Number.isNaN(yextDayMs(v));

export function parseYextCursor(raw: string | null): YextCursor | null {
  if (raw === null) return null;
  const c = JSON.parse(raw) as YextCursor;
  if (
    !c ||
    (c.pass !== "historical" && c.pass !== "incremental") ||
    !YEXT_STEPS.includes(c.step) ||
    (c.pageToken !== null && typeof c.pageToken !== "string") ||
    (c.pageToken !== null && c.step === "done") ||
    Number.isNaN(yextDayMs(c.from)) ||
    Number.isNaN(yextDayMs(c.until)) ||
    c.from > c.until ||
    !optionalDay(c.analyticsFrom) ||
    !optionalDay(c.analyticsUntil) ||
    !optionalDay(c.window) ||
    !optionalDay(c.through) ||
    (c.analyticsFrom === undefined) !== (c.analyticsUntil === undefined) ||
    (c.analyticsFrom !== undefined && c.analyticsFrom > c.analyticsUntil!) ||
    (c.window !== undefined && (c.analyticsFrom === undefined || c.window < c.analyticsFrom || c.window > c.analyticsUntil!)) ||
    (c.denied !== undefined && !(Array.isArray(c.denied) && c.denied.every((d) => YEXT_OPTIONAL_STREAMS.includes(d))))
  ) {
    throw new Error("Yext checkpoint is not in the expected shape");
  }
  return c;
}

export function yextConnector(options: YextConnectorOptions): Connector {
  const client = options.client ?? yextClient(options);
  const now = options.now ?? (() => new Date());

  /** The analytics days a new pass reads: up to yesterday, from where the last finished pass left off. */
  function analyticsDays(saved: YextCursor | null, mode: "historical" | "incremental", floor: number): { analyticsFrom: string; analyticsUntil: string } {
    const yesterday = yextDayMs(day(now().getTime())) - DAY_MS;
    let from: number;
    // The import, and the first pass after one that read none (from before analytics, or without access), read two years.
    if (mode === "historical") from = floor;
    else if (saved?.through !== undefined) from = yextDayMs(saved.through) - YEXT_ANALYTICS_REVISIT_DAYS * DAY_MS;
    else if (saved?.step === "done") from = floor;
    else from = yextDayMs(day(now().getTime())) - YEXT_FIRST_PASS_DAYS * DAY_MS;
    return { analyticsFrom: day(Math.min(Math.max(from, floor), yesterday)), analyticsUntil: day(yesterday) };
  }

  async function* pages(mode: "historical" | "incremental", context: SyncContext): AsyncIterable<SourceBatch> {
    const saved = parseYextCursor(context.cursor);
    const today = day(now().getTime());
    const floor = yextDayMs(day(now().getTime() - YEXT_HISTORY_DAYS * DAY_MS));
    const carried = { ...(saved?.through !== undefined ? { through: saved.through } : {}), ...(saved?.denied?.length ? { denied: saved.denied } : {}) };
    let cursor: YextCursor;
    if (mode === "historical") {
      // A finished import stays finished; an interrupted one resumes.
      cursor = saved?.pass === "historical" ? saved : { pass: "historical", step: "locations", pageToken: null, from: day(floor), until: today, ...carried, ...analyticsDays(saved, mode, floor) };
    } else if (saved && saved.step !== "done" && saved.pass === "incremental") {
      cursor = saved;
    } else {
      // Follow on from the last finished pass, whichever kind it was.
      const after = saved?.step === "done" ? yextDayMs(saved.until) - YEXT_OVERLAP_DAYS * DAY_MS : now().getTime() - (YEXT_FIRST_PASS_DAYS - 1) * DAY_MS;
      const from = day(Math.max(Math.min(after, yextDayMs(today)), floor));
      cursor = { pass: "incremental", step: "locations", pageToken: null, from, until: today, ...carried, ...analyticsDays(saved, mode, floor) };
    }
    // A checkpoint from before analytics were read, resumed mid-pass.
    if (cursor.step !== "done" && cursor.analyticsFrom === undefined) cursor = { ...cursor, ...analyticsDays(null, "historical", floor) };

    const denied = (stream: Optional) => cursor.denied?.includes(stream) ?? false;
    const withDenied = (stream: Optional, on: boolean): YextCursor => {
      const { denied: _, ...rest } = cursor;
      const list = (cursor.denied ?? []).filter((d) => d !== stream).concat(on ? [stream] : []);
      return list.length ? { ...rest, denied: list } : rest;
    };

    while (cursor.step !== "done") {
      const ctx: YextContext = { receivedAt: now().toISOString() };
      const step = cursor.step;
      let events: YextBrainEvent[] = [];
      let next: YextCursor;
      try {
        if (step === "locations" || step === "reviews" || step === "listings") {
          const page =
            step === "locations"
              ? yextPage(await client.locations(cursor.pageToken), "entities")
              : step === "reviews"
                ? yextPage(await client.reviews({ from: cursor.from, until: cursor.until }, cursor.pageToken), "reviews")
                : yextPage(await client.listings(cursor.pageToken), "listings");
          const shape = step === "locations" ? yextLocationEvent : step === "reviews" ? yextReviewEvent : yextListingEvent;
          events = page.items.flatMap((item) => shape(item, ctx) ?? []);
          const following: Step = step === "locations" ? "reviews" : step === "reviews" ? "listings" : "analytics";
          if (step === "listings") cursor = withDenied("listings", false);
          next = page.pageToken ? { ...cursor, pageToken: page.pageToken } : { ...cursor, step: following, pageToken: null };
        } else {
          const start = cursor.window ?? cursor.analyticsFrom!;
          const last = cursor.analyticsUntil!;
          const end = day(Math.min(yextDayMs(start) + (YEXT_REPORT_MAX_DAYS - 1) * DAY_MS, yextDayMs(last)));
          const range = { from: start, until: end };
          const totals = yextReportRows(await client.report("totals", range));
          const actions = yextReportRows(await client.report("actions", range));
          events = yextMetricsEvents(totals, actions, { ...ctx, ...range });
          cursor = withDenied("analytics", false);
          next = end < last ? { ...cursor, window: day(yextDayMs(end) + DAY_MS) } : { ...cursor, step: "done", through: last };
          if (next.step === "done") delete next.window;
        }
      } catch (error) {
        // Without access to listings or analytics, skip the stream and carry on; anything else goes to runSync.
        if (!(error instanceof YextApiError && error.status === 403 && (step === "listings" || step === "analytics"))) throw error;
        if (!denied(step)) events = [yextNotReadEvent(step, error.status, ctx)];
        cursor = withDenied(step, true);
        next = step === "listings" ? { ...cursor, step: "analytics", pageToken: null } : { ...cursor, step: "done" };
        delete next.window;
      }
      cursor = next;
      yield { events, cursor: JSON.stringify(cursor) };
    }
  }

  return {
    source: "yext",
    historicalImport: (context) => pages("historical", context),
    incrementalSync: (context) => pages("incremental", context),
    writes: YEXT_WRITES,
  };
}
