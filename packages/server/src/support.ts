import type { InMemoryStore, IntegrationStatus, WebhookHealthCounts, WebhookHealthStore, WebhookRejectReason } from "@karatos/core";
import type { SqlClient } from "@karatos/store-postgres";
import { describeStoreHours, type StoreHours } from "@karatos/retail";
import type { DocSearchStatus } from "./doc-search.js";
import type { FileSearchStatus } from "./file-search.js";
import type { SupportReasoningStatus } from "./reasoning.js";
import type { SkippedIntegration, SyncStatus } from "./sync.js";

/**
 * Support access: what someone debugging an instance may see without seeing
 * the client's business. Everything here is operational metadata (versions,
 * timings, setting names, counts). Payloads, entity ids, customer references,
 * amounts, names, recommendation text and signal values never reach it.
 */

/** Days of event counts the status covers when the caller doesn't say. */
export const SUPPORT_EVENT_DAYS = 14;
/** The most days of event counts one status covers. */
export const MAX_SUPPORT_EVENT_DAYS = 90;
/** The longest error message the status shows, after scrubbing. */
export const MAX_SUPPORT_ERROR_CHARS = 200;

export interface DeadLetterCount {
  /** Null when the input didn't name a source. */
  source: string | null;
  reason: string;
  count: number;
}

export interface EventDayCount {
  /** YYYY-MM-DD, UTC, by when the event was received. */
  day: string;
  source: string;
  type: string;
  count: number;
}

/** Read-only queries for the support status. Each returns names and counts only. */
export interface SupportDiagnostics {
  /** Names of the migrations applied to the database, in order. */
  appliedMigrations(): Promise<string[]>;
  deadLetterCounts(organizationId: string): Promise<DeadLetterCount[]>;
  /** Events received at or after `since`, counted by day, source and type. */
  eventCountsByDay(organizationId: string, since: Date): Promise<EventDayCount[]>;
}

/** The diagnostics queries against the instance's Postgres database. */
export function postgresDiagnostics(db: SqlClient): SupportDiagnostics {
  return {
    async appliedMigrations() {
      const { rows } = await db.query<{ name: string }>("select name from schema_migrations order by name");
      return rows.map((r) => r.name);
    },
    async deadLetterCounts(organizationId) {
      // A dead letter that couldn't name an organization still arrived at this one-client instance.
      const { rows } = await db.query<{ source: string | null; reason: string; count: string | number }>(
        `select source, reason, count(*) as count from dead_letter_events
          where organization_id = $1 or organization_id is null
          group by source, reason`,
        [organizationId],
      );
      return rows.map((r) => ({ source: r.source, reason: r.reason, count: Number(r.count) }));
    },
    async eventCountsByDay(organizationId, since) {
      const { rows } = await db.query<{ day: string; source: string; type: string; count: string | number }>(
        `select to_char(received_at at time zone 'UTC', 'YYYY-MM-DD') as day, source, type, count(*) as count from events
          where organization_id = $1 and received_at >= $2
          group by 1, 2, 3`,
        [organizationId, since.toISOString()],
      );
      return rows.map((r) => ({ day: r.day, source: r.source, type: r.type, count: Number(r.count) }));
    },
  };
}

/** The same queries over an in-process store, for tests and local runs. */
export function inMemoryDiagnostics(store: InMemoryStore, migrations: readonly string[] = []): SupportDiagnostics {
  const tally = <T>(items: T[], key: (item: T) => string) => {
    const counts = new Map<string, { item: T; count: number }>();
    for (const item of items) {
      const k = key(item);
      const entry = counts.get(k);
      if (entry) entry.count++;
      else counts.set(k, { item, count: 1 });
    }
    return [...counts.values()];
  };
  return {
    async appliedMigrations() {
      return [...migrations];
    },
    async deadLetterCounts(organizationId) {
      const mine = store.deadLetters.filter((d) => d.organizationId === undefined || d.organizationId === organizationId);
      return tally(mine, (d) => JSON.stringify([d.source ?? null, d.reason])).map(({ item, count }) => ({ source: item.source ?? null, reason: item.reason, count }));
    },
    async eventCountsByDay(organizationId, since) {
      const mine = store.events
        .filter((e) => e.organizationId === organizationId && Date.parse(e.receivedAt) >= since.getTime())
        .map((e) => ({ day: new Date(e.receivedAt).toISOString().slice(0, 10), source: e.source, type: e.type }));
      return tally(mine, (e) => JSON.stringify([e.day, e.source, e.type])).map(({ item, count }) => ({ ...item, count }));
    },
  };
}

/** Source names and reason classes the status shows as they are; anything else is grouped as "other". */
const LABEL = /^[a-z0-9][a-z0-9_.-]{0,63}$/;

/**
 * A source or type name fit to show. Sources come from callers and from
 * input that failed validation, so a free-text one is grouped as "other"
 * rather than shown.
 */
export function supportLabel(value: string | null | undefined): string {
  if (value === null || value === undefined) return "unknown";
  return LABEL.test(value) ? value : "other";
}

/** Text before the last `@` and a dot with text on both sides after it, checked without a regular expression. */
function looksLikeEmail(word: string): boolean {
  const at = word.lastIndexOf("@");
  if (at <= 0) return false;
  const dot = word.lastIndexOf(".");
  return dot > at + 1 && dot < word.length - 1;
}

/** Vendor text longer than this is cut before it is scrubbed, so no pattern runs over unbounded input. */
export const MAX_SUPPORT_SCRUB_INPUT = 4096;

/**
 * Makes an error message fit to show someone who may not see the client's
 * data: email addresses, bearer tokens, URL paths and query strings,
 * secret-named values, other key-shaped runs and numbers of six or more
 * digits are replaced, control characters dropped, and the result capped at
 * `max` characters. Vendor text can still name something it doesn't mark as
 * sensitive, so the status shows only each connector's last error.
 */
export function scrubSupportText(text: string, max: number = MAX_SUPPORT_ERROR_CHARS): string {
  const scrubbed = text
    .slice(0, MAX_SUPPORT_SCRUB_INPUT)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/[^\s<>()"',;:]+/g, (word) => (looksLikeEmail(word) ? "[email]" : word))
    .replace(/\b(bearer|basic)\s+\S+/gi, "$1 [redacted]")
    // A URL keeps only its host: paths and query strings can carry ids, names and keys.
    .replace(/\b(https?:\/\/[^\s/?#]+)\S*/gi, "$1/[redacted]")
    .replace(/\b([a-z0-9_-]*(?:key|token|secret|password|passwd|pwd|signature|sig|authorization|auth|session|cookie))(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s&,;]+)/gi, "$1$2[redacted]")
    .replace(/[A-Za-z0-9_+/=.-]{20,}/g, (run) => ((/[0-9]/.test(run) && /[A-Za-z]/.test(run)) || run.length >= 32 ? "[redacted]" : run))
    .replace(/\d[\d -]{4,}\d/g, (run) => (/^\d{4}-\d{2}-\d{2}$/.test(run) || run.replace(/\D/g, "").length < 6 ? run : "[number]"))
    .replace(/\s+/g, " ")
    .trim();
  return scrubbed.length > max ? `${scrubbed.slice(0, max)}…` : scrubbed;
}

/**
 * One tunable rule setting as the instance runs it: a number, or for BENCH_STAGE_LIMIT_DAYS days by stage.
 * For BENCH_LABOR_RATE and BENCH_DAILY_HOURS, `value` is everyone's figure and `jewelers` counts jewelers
 * with their own, whose names and figures are never shown.
 */
export interface SupportLimit {
  value: number | Readonly<Record<string, number>>;
  default: number | Readonly<Record<string, number>>;
  isDefault: boolean;
  jewelers?: number;
}

/** Only numbers, booleans and setting or stage names, whatever the caller passes. */
function supportLimits(limits: Readonly<Record<string, SupportLimit>>): Record<string, SupportLimit> {
  const figure = (v: SupportLimit["value"]): SupportLimit["value"] =>
    typeof v === "number" ? v : Object.fromEntries(Object.entries(v).filter(([k, n]) => LABEL.test(k) && typeof n === "number"));
  return Object.fromEntries(
    Object.entries(limits)
      .filter(([name]) => /^[A-Z][A-Z0-9_]{0,63}$/.test(name))
      .map(([name, l]) => [
        name,
        { value: figure(l.value), default: figure(l.default), isDefault: l.isDefault === true, ...(typeof l.jewelers === "number" ? { jewelers: l.jewelers } : {}) },
      ]),
  );
}

export interface SupportStatusOptions {
  instanceName: string;
  /** The image's package version. */
  version: string;
  startedAt: Date;
  retentionDays: number;
  /** Settings the rules read: the store's hours and the awaiting-reply wait. Absent: the status reports settings as null. */
  settings?: { storeHours: StoreHours; awaitingReplyHours: number; productDetails?: SupportProductDetails };
  /** Every tunable rule setting's effective value and whether it is the default, by setting name. Absent: the status reports limits as null. */
  limits?: Readonly<Record<string, SupportLimit>>;
  /** Department ids the instance runs. */
  departments: readonly string[];
  /** ENABLED_INTEGRATIONS. */
  enabledIntegrations: readonly string[];
  /** Integrations listed but not syncing, with why: setting names only. */
  skipped?: readonly SkippedIntegration[];
  /** The last run of each syncing connector. */
  syncStatus?: () => readonly SyncStatus[];
  /** Scheduled reasoning's last run. Absent: the status reports reasoning as null. */
  reasoning?: () => SupportReasoningStatus;
  /** Documentation search: its embedder and last index sync. Absent: the status reports docSearch as null. */
  docSearch?: () => DocSearchStatus;
  /** Business file search: its embedder and last index sync, as times and counts only. Absent: the status reports fileSearch as null. */
  fileSearch?: () => FileSearchStatus;
  diagnostics: SupportDiagnostics;
  /** Webhook delivery health, as the route records it. Absent: the status reports webhooks as null. */
  webhookHealth?: Pick<WebhookHealthStore, "readWebhookHealth">;
  now?: () => Date;
}

/**
 * One enabled integration's webhook delivery health as support sees it: times, counts over the last 24 hours and the
 * category the last delivery turned away fell in. Never a body, header, signature, secret or delivery id, and not the
 * rate window or early-sync times the instance keeps beside them.
 */
export interface SupportWebhookHealth {
  id: string;
  receivingSince: string | null;
  lastAcceptedAt: string | null;
  lastRejectedAt: string | null;
  lastRejectedReason: WebhookRejectReason | null;
  last24h: WebhookHealthCounts;
}

export interface SupportLastSync {
  mode: SyncStatus["mode"];
  outcome: SyncStatus["outcome"];
  startedAt: string;
  finishedAt: string;
  ingested: number | null;
  duplicates: number | null;
  deadLettered: number | null;
  batches: number | null;
  error: string | null;
}

export interface SupportIntegrationStatus {
  id: string;
  configured: boolean;
  missingSettings: string[];
  syncing: boolean;
  /** Why it isn't syncing, naming settings but never their values. Null when it is. */
  notSyncingReason: string | null;
  /** Null until it has run since the instance started. */
  lastSync: SupportLastSync | null;
}

/**
 * Which Shopify metafields the instance reads each piece's details from (SHOPIFY_DETAIL_METAFIELDS: setting names,
 * namespace.key, never a value read), whether that is the default mapping, and PRICE_USE_SHIPPING_WEIGHT.
 */
export interface SupportProductDetails {
  shopifyDetailMetafields: Record<string, string[]>;
  isDefault: boolean;
  priceUseShippingWeight: boolean;
}

export interface SupportSettings {
  storeHours: ReturnType<typeof describeStoreHours>;
  awaitingReplyHours: number;
  /** Absent when the instance doesn't report it. */
  productDetails?: SupportProductDetails;
}

const METAFIELD_KEY = /^[A-Za-z0-9_-]{2,64}\.[A-Za-z0-9_-]{2,64}$/;

/** Only setting and metafield key names, and booleans, whatever the caller passes. */
function supportProductDetails(d: SupportProductDetails): SupportProductDetails {
  const mapping = Object.fromEntries(
    Object.entries(d.shopifyDetailMetafields)
      .filter(([field]) => /^[a-zA-Z]{1,32}$/.test(field))
      .map(([field, keys]) => [field, (Array.isArray(keys) ? keys : []).filter((k) => typeof k === "string" && METAFIELD_KEY.test(k))]),
  );
  return { shopifyDetailMetafields: mapping, isDefault: d.isDefault === true, priceUseShippingWeight: d.priceUseShippingWeight === true };
}

export interface SupportStatus {
  instance: { name: string; organizationId: string; version: string; startedAt: string; uptimeSeconds: number };
  migrations: { count: number; applied: string[] };
  retention: { rawRetentionDays: number };
  /** The store's hours as the instance read them, and the awaiting-reply wait. Settings only, never business data. Null when not reported. */
  settings: SupportSettings | null;
  /**
   * Every tunable rule setting (AWAITING_REPLY_HOURS, BENCH_*, the retail day limits) by name: its effective value, its
   * default and whether it is the default. Setting values only, never business data. Null when not reported.
   */
  limits: Record<string, SupportLimit> | null;
  departments: string[];
  integrations: SupportIntegrationStatus[];
  /** Scheduled reasoning: whether it is on, and its last run as times, outcome and counts. Null when not reported. */
  reasoning: SupportReasoningStatus | null;
  /** Documentation search: the embedder, whether the index is syncing, and the last sync's times, outcome and counts. Null when not reported. */
  docSearch: DocSearchStatus | null;
  /**
   * Business file search: the embedder, whether the index is syncing, how many exclusions are set, and the last
   * sync's times, outcome and counts. Never a file's name, id, folder or text. Null when not reported.
   */
  fileSearch: FileSearchStatus | null;
  /**
   * Webhook delivery health of each enabled integration the route has taken deliveries for: times, 24-hour counts and
   * the last turned-away category. Null when not kept, or when it couldn't be read.
   */
  webhooks: SupportWebhookHealth[] | null;
  deadLetters: { total: number; bySource: Record<string, number>; byReason: Record<string, number> };
  events: { days: number; since: string; total: number; byDay: EventDayCount[] };
}

const DAY_MS = 86_400_000;

function add(into: Record<string, number>, key: string, count: number): void {
  into[key] = (into[key] ?? 0) + count;
}

/** Builds the support status: operational metadata and counts, never business data. */
export async function supportStatus(
  organizationId: string,
  options: SupportStatusOptions,
  integrations: readonly IntegrationStatus[],
  days: number = SUPPORT_EVENT_DAYS,
): Promise<SupportStatus> {
  const now = (options.now ?? (() => new Date()))();
  const todayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const since = new Date(todayStart - (days - 1) * DAY_MS);
  const [migrations, deadLetters, events, webhookHealth] = await Promise.all([
    options.diagnostics.appliedMigrations(),
    options.diagnostics.deadLetterCounts(organizationId),
    options.diagnostics.eventCountsByDay(organizationId, since),
    // Delivery health is a nice-to-have here: when it can't be read, the rest of the status still stands.
    options.webhookHealth ? options.webhookHealth.readWebhookHealth(organizationId, now).catch(() => null) : Promise.resolve(null),
  ]);
  const enabled = new Set(options.enabledIntegrations);

  const bySource: Record<string, number> = {};
  const byReason: Record<string, number> = {};
  for (const d of deadLetters) {
    add(bySource, supportLabel(d.source), d.count);
    add(byReason, supportLabel(d.reason), d.count);
  }

  const grouped = new Map<string, EventDayCount>();
  for (const e of events) {
    const row = { day: e.day, source: supportLabel(e.source), type: supportLabel(e.type), count: e.count };
    const key = JSON.stringify([row.day, row.source, row.type]);
    const seen = grouped.get(key);
    if (seen) seen.count += row.count;
    else grouped.set(key, row);
  }
  const byDay = [...grouped.values()].sort((a, b) => a.day.localeCompare(b.day) || a.source.localeCompare(b.source) || a.type.localeCompare(b.type));

  const runs = new Map((options.syncStatus?.() ?? []).map((s) => [s.id, s]));
  const skipped = new Map((options.skipped ?? []).map((s) => [s.id, s.reason]));
  const catalog = new Map(integrations.map((i) => [i.id, i]));

  return {
    instance: {
      name: options.instanceName,
      organizationId,
      version: options.version,
      startedAt: options.startedAt.toISOString(),
      uptimeSeconds: Math.max(0, Math.floor((now.getTime() - options.startedAt.getTime()) / 1000)),
    },
    migrations: { count: migrations.length, applied: migrations },
    retention: { rawRetentionDays: options.retentionDays },
    settings: options.settings
      ? {
          storeHours: describeStoreHours(options.settings.storeHours),
          awaitingReplyHours: options.settings.awaitingReplyHours,
          ...(options.settings.productDetails ? { productDetails: supportProductDetails(options.settings.productDetails) } : {}),
        }
      : null,
    limits: options.limits ? supportLimits(options.limits) : null,
    departments: [...options.departments],
    integrations: [...new Set(options.enabledIntegrations)].map((id) => {
      const run = runs.get(id);
      const reason = skipped.get(id);
      return {
        id,
        configured: catalog.get(id)?.configured ?? false,
        missingSettings: [...(catalog.get(id)?.missingSettings ?? [])],
        syncing: reason === undefined,
        notSyncingReason: reason ?? null,
        lastSync: run
          ? {
              mode: run.mode,
              outcome: run.outcome,
              startedAt: run.startedAt,
              finishedAt: run.finishedAt,
              ingested: run.report?.ingested ?? null,
              duplicates: run.report?.duplicates ?? null,
              deadLettered: run.report?.deadLettered ?? null,
              batches: run.report?.batches ?? null,
              error: run.error === undefined ? null : scrubSupportText(run.error),
            }
          : null,
      };
    }),
    reasoning: options.reasoning?.() ?? null,
    docSearch: options.docSearch?.() ?? null,
    fileSearch: options.fileSearch?.() ?? null,
    webhooks:
      webhookHealth === null
        ? null
        : webhookHealth
            .filter((h) => enabled.has(h.integration))
            .map((h) => ({
              id: supportLabel(h.integration),
              receivingSince: h.receivingSince,
              lastAcceptedAt: h.lastAcceptedAt,
              lastRejectedAt: h.lastRejectedAt,
              lastRejectedReason: h.lastRejectedReason,
              last24h: { accepted: h.last24h.accepted, rejected: h.last24h.rejected, pings: h.last24h.pings, earlySyncs: h.last24h.earlySyncs, replays: h.last24h.replays },
            })),
    deadLetters: { total: deadLetters.reduce((n, d) => n + d.count, 0), bySource, byReason },
    events: { days, since: since.toISOString(), total: byDay.reduce((n, e) => n + e.count, 0), byDay },
  };
}
