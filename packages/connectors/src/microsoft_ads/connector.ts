import type { Connector, SourceBatch, SyncContext, WriteAction } from "@karatos/core";
import { MICROSOFT_ADS_DEFAULT_TIME_ZONE, MICROSOFT_ADS_MAX_RANGE_DAYS, microsoftAdsClient, microsoftAdsDayMs, type MicrosoftAdsClient, type MicrosoftAdsClientOptions } from "./client.js";
import { microsoftAdsCampaignEvent } from "./normalize.js";

/**
 * Reads one Microsoft Advertising account's campaign performance by day, a
 * month-long report at a time. The historical import reads two years, up to
 * today; each later sync reads again from MICROSOFT_ADS_REVISIT_DAYS before
 * the last day the previous pass read, since Microsoft keeps attributing
 * conversions to past clicks, and a revised row is stored as a new version.
 *
 * Each report is one batch and one checkpoint, which keeps the pass's days
 * and the window being read, so a resumed pass asks for that window's report
 * again and goes on from there.
 */

/**
 * Declared so they can be gated and audited; none runs while writes are off,
 * and the client only reads. Each changes what the store spends, so each
 * needs a named person's approval and is capped low.
 */
export const MICROSOFT_ADS_WRITES: WriteAction[] = [
  { integration: "microsoft_ads", name: "pause_campaign", description: "Pause a Microsoft Advertising campaign that is spending without bringing in sales", kind: "update", approval: "each", dailyCap: 5 },
  { integration: "microsoft_ads", name: "set_campaign_budget", description: "Change a Microsoft Advertising campaign's daily budget", kind: "update", approval: "each", dailyCap: 5 },
];

/** Each later pass reads again from this many days before the previous pass's last day: Microsoft's default conversion window after a click. */
export const MICROSOFT_ADS_REVISIT_DAYS = 30;

/** Where a sync stands. Serialized as the runSync checkpoint. */
export interface MicrosoftAdsCursor {
  pass: "historical" | "incremental";
  done: boolean;
  /** The first day of the pass, YYYY-MM-DD. */
  from: string;
  /** The last day of the pass. */
  until: string;
  /** The first day of the window being read. */
  windowStart: string;
}

export interface MicrosoftAdsConnectorOptions extends MicrosoftAdsClientOptions {
  /** Days older than this many years are skipped. Defaults to 2. */
  historyYears?: number;
  now?: () => Date;
  /** Injected client, for tests; built from the other options otherwise. */
  client?: MicrosoftAdsClient;
}

const DAY_MS = 86_400_000;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function parseMicrosoftAdsCursor(raw: string | null): MicrosoftAdsCursor | null {
  if (raw === null) return null;
  let c: unknown;
  try {
    c = JSON.parse(raw);
  } catch {
    c = null;
  }
  // Anything but an object reads as a checkpoint without the fields asked for.
  const r = (c ?? {}) as Record<string, unknown>;
  const [from, until, windowStart] = [r.from, r.until, r.windowStart].map(microsoftAdsDayMs) as [number, number, number];
  // The window's start lies within the pass, which also means the pass doesn't end before it starts.
  const ok = (r.pass === "historical" || r.pass === "incremental") && typeof r.done === "boolean" && from <= windowStart && windowStart <= until;
  if (!ok) throw new Error("Microsoft Advertising checkpoint is not in the expected shape");
  return { pass: r.pass, done: r.done, from: r.from, until: r.until, windowStart: r.windowStart } as MicrosoftAdsCursor;
}

export function microsoftAdsConnector(options: MicrosoftAdsConnectorOptions): Connector {
  const client = options.client ?? microsoftAdsClient(options);
  const now = options.now ?? (() => new Date());
  const historyYears = options.historyYears ?? 2;
  if (!Number.isInteger(historyYears) || historyYears < 1) throw new Error("historyYears must be a positive whole number");
  const timeZone = options.reportTimeZone?.trim() || MICROSOFT_ADS_DEFAULT_TIME_ZONE;
  const today = () => day(now().getTime());

  const start = (pass: MicrosoftAdsCursor["pass"], from: string): MicrosoftAdsCursor => ({ pass, done: false, from, until: today(), windowStart: from });

  function startHistorical(): MicrosoftAdsCursor {
    const first = new Date(`${today()}T00:00:00Z`);
    first.setUTCFullYear(first.getUTCFullYear() - historyYears);
    return start("historical", day(first.getTime()));
  }

  function startIncremental(previous: MicrosoftAdsCursor | null): MicrosoftAdsCursor {
    const t = microsoftAdsDayMs(today());
    const last = previous ? microsoftAdsDayMs(previous.until) : t;
    return start("incremental", day(Math.min(last - MICROSOFT_ADS_REVISIT_DAYS * DAY_MS, t)));
  }

  async function* pages(mode: MicrosoftAdsCursor["pass"], context: SyncContext): AsyncIterable<SourceBatch> {
    const saved = parseMicrosoftAdsCursor(context.cursor);
    // A finished import stays finished, and an interrupted pass resumes.
    let cursor = mode === "historical" ? (saved?.pass === "historical" ? saved : startHistorical()) : saved?.pass === "incremental" && !saved.done ? saved : startIncremental(saved);
    while (!cursor.done) {
      const windowEnd = day(Math.min(microsoftAdsDayMs(cursor.windowStart) + (MICROSOFT_ADS_MAX_RANGE_DAYS - 1) * DAY_MS, microsoftAdsDayMs(cursor.until)));
      const report = await client.report({ start: cursor.windowStart, end: windowEnd });
      const receivedAt = now().toISOString();
      const events = report.rows.map((row) => microsoftAdsCampaignEvent(row, { accountId: client.accountId, timeZone, receivedAt }));
      cursor = windowEnd < cursor.until ? { ...cursor, windowStart: day(microsoftAdsDayMs(windowEnd) + DAY_MS) } : { ...cursor, done: true, windowStart: cursor.from };
      yield { events, cursor: JSON.stringify(cursor) };
    }
  }

  return {
    source: "microsoft_ads",
    historicalImport: (context) => pages("historical", context),
    incrementalSync: (context) => pages("incremental", context),
    writes: MICROSOFT_ADS_WRITES,
  };
}
