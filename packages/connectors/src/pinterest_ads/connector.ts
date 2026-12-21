import type { Connector, SourceBatch, SyncContext, WriteAction } from "@karatos/core";
import { pinterestDayMs } from "../pinterest/client.js";
import { PINTEREST_ADS_CAMPAIGNS_PER_READ, PINTEREST_ADS_LOOKBACK_DAYS, PINTEREST_ADS_MAX_RANGE_DAYS, pinterestAdsClient, type PinterestAdsClient, type PinterestAdsClientOptions } from "./client.js";
import { pinterestAdsCampaignEvent, pinterestAdsCampaignPage, pinterestAdsCurrency, type PinterestAdsCampaign, type PinterestAdsContext } from "./normalize.js";

/**
 * Reads one Pinterest ad account's campaigns and their analytics by day.
 * Pinterest's campaign analytics reach back 90 days, so the historical
 * import reads those 90 days, up to today; each later sync reads again from
 * PINTEREST_ADS_REVISIT_DAYS before the last day the previous pass read
 * (never further back than Pinterest keeps), since Pinterest keeps
 * attributing checkouts to past clicks, and a revised row is stored as a
 * new version.
 *
 * Each pass first reads the ad account (for its currency) and its whole
 * campaign list, which is small, then the analytics for 250 campaigns at a
 * time. Each analytics read is one batch and one checkpoint, which keeps the
 * pass's days, the window and the next group of campaigns, so a resumed pass
 * lists the campaigns again and goes on from there.
 */

/**
 * Declared so they can be gated and audited; none runs while writes are off,
 * and the connection holds ads:read only. Each changes what the store
 * spends, so each needs a named person's approval and is capped low.
 */
export const PINTEREST_ADS_WRITES: WriteAction[] = [
  { integration: "pinterest_ads", name: "pause_campaign", description: "Pause a Pinterest Ads campaign that is spending without bringing in sales", kind: "update", approval: "each", dailyCap: 5 },
  { integration: "pinterest_ads", name: "set_campaign_budget", description: "Change a Pinterest Ads campaign's daily spend cap", kind: "update", approval: "each", dailyCap: 5 },
];

/** Each later pass reads again from this many days before the previous pass's last day: Pinterest's default click window. */
export const PINTEREST_ADS_REVISIT_DAYS = 30;

/** Where a sync stands. Serialized as the runSync checkpoint. */
export interface PinterestAdsCursor {
  pass: "historical" | "incremental";
  done: boolean;
  /** The first day of the pass, YYYY-MM-DD in UTC. */
  from: string;
  /** The last day of the pass. */
  until: string;
  /** The first day of the window being read. */
  windowStart: string;
  /** The next group of campaigns in the window, from 0, PINTEREST_ADS_CAMPAIGNS_PER_READ to a group. */
  group: number;
}

export interface PinterestAdsConnectorOptions extends PinterestAdsClientOptions {
  now?: () => Date;
  /** Injected client, for tests; built from the other options otherwise. */
  client?: PinterestAdsClient;
}

const DAY_MS = 86_400_000;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function parsePinterestAdsCursor(raw: string | null): PinterestAdsCursor | null {
  if (raw === null) return null;
  let c: unknown;
  try {
    c = JSON.parse(raw);
  } catch {
    c = null;
  }
  // Anything but an object reads as a checkpoint without the fields asked for.
  const r = (c ?? {}) as Record<string, unknown>;
  const [from, until, windowStart] = [r.from, r.until, r.windowStart].map(pinterestDayMs) as [number, number, number];
  // The window's start lies within the pass, which also means the pass doesn't end before it starts.
  const ok = (r.pass === "historical" || r.pass === "incremental") && typeof r.done === "boolean" && from <= windowStart && windowStart <= until && Number.isSafeInteger(r.group) && (r.group as number) >= 0;
  if (!ok) throw new Error("Pinterest Ads checkpoint is not in the expected shape");
  return { pass: r.pass, done: r.done, from: r.from, until: r.until, windowStart: r.windowStart, group: r.group } as PinterestAdsCursor;
}

export function pinterestAdsConnector(options: PinterestAdsConnectorOptions): Connector {
  const now = options.now ?? (() => new Date());
  const client = options.client ?? pinterestAdsClient({ clock: () => now().getTime(), ...options });
  const today = () => day(now().getTime());
  /** The first day Pinterest still reads: 89 days before today, so 90 with today. */
  const oldest = () => day(pinterestDayMs(today()) - (PINTEREST_ADS_LOOKBACK_DAYS - 1) * DAY_MS);

  const start = (pass: PinterestAdsCursor["pass"], from: string): PinterestAdsCursor => ({ pass, done: false, from, until: today(), windowStart: from, group: 0 });

  function startIncremental(previous: PinterestAdsCursor | null): PinterestAdsCursor {
    const t = pinterestDayMs(today());
    const last = previous ? pinterestDayMs(previous.until) : t;
    // A start before Pinterest's reach is moved up to the oldest day it keeps, below, as a resumed pass's is.
    return start("incremental", day(Math.min(last - PINTEREST_ADS_REVISIT_DAYS * DAY_MS, t)));
  }

  /** The account's currency and every campaign that can have spend, read again at the start of each run. */
  async function campaignList(): Promise<{ currency: string | undefined; campaigns: Map<string, PinterestAdsCampaign> }> {
    const currency = pinterestAdsCurrency(await client.adAccount());
    const campaigns = new Map<string, PinterestAdsCampaign>();
    let bookmark: string | null = null;
    do {
      const page = pinterestAdsCampaignPage(await client.campaigns(bookmark));
      for (const [id, c] of page.campaigns) campaigns.set(id, c);
      if (page.bookmark !== undefined && page.bookmark === bookmark) throw new Error("Pinterest gave the same campaign page bookmark twice");
      bookmark = page.bookmark ?? null;
    } while (bookmark !== null);
    return { currency, campaigns };
  }

  async function* pages(mode: PinterestAdsCursor["pass"], context: SyncContext): AsyncIterable<SourceBatch> {
    const saved = parsePinterestAdsCursor(context.cursor);
    // A finished import stays finished, and an interrupted pass resumes.
    let cursor = mode === "historical" ? (saved?.pass === "historical" ? saved : start("historical", oldest())) : saved?.pass === "incremental" && !saved.done ? saved : startIncremental(saved);
    if (cursor.done) return;
    // A pass resumed days later can't read what has since passed out of Pinterest's reach; it starts at the oldest day left.
    if (cursor.windowStart < oldest()) cursor = { ...cursor, from: oldest(), windowStart: oldest(), until: cursor.until < oldest() ? today() : cursor.until, group: 0 };
    const { currency, campaigns } = await campaignList();
    const ids = [...campaigns.keys()].sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
    while (!cursor.done) {
      const windowEnd = day(Math.min(pinterestDayMs(cursor.windowStart) + (PINTEREST_ADS_MAX_RANGE_DAYS - 1) * DAY_MS, pinterestDayMs(cursor.until)));
      const group = ids.slice(cursor.group * PINTEREST_ADS_CAMPAIGNS_PER_READ, (cursor.group + 1) * PINTEREST_ADS_CAMPAIGNS_PER_READ);
      const rows = group.length ? await client.campaignAnalytics({ startDate: cursor.windowStart, endDate: windowEnd, campaignIds: group }) : [];
      const ctx: PinterestAdsContext = { adAccountId: client.adAccountId, currency, campaigns, receivedAt: now().toISOString() };
      const events = rows.map((row) => pinterestAdsCampaignEvent(row, ctx));
      if ((cursor.group + 1) * PINTEREST_ADS_CAMPAIGNS_PER_READ < ids.length) cursor = { ...cursor, group: cursor.group + 1 };
      else if (windowEnd < cursor.until) cursor = { ...cursor, windowStart: day(pinterestDayMs(windowEnd) + DAY_MS), group: 0 };
      else cursor = { ...cursor, done: true, windowStart: cursor.from, group: 0 };
      yield { events, cursor: JSON.stringify(cursor) };
    }
  }

  return {
    source: "pinterest_ads",
    historicalImport: (context) => pages("historical", context),
    incrementalSync: (context) => pages("incremental", context),
    writes: PINTEREST_ADS_WRITES,
  };
}
