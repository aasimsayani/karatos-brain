import { INTEGRATIONS, planSecrets, type BackupRunStore, type IntegrationStatus, type MemoryStore, type SavedBackupRun, type SavedVerifyRun, type SecretsManifest, type VerifyRunStore, type WebhookHealthRecord, type WebhookHealthStore, type WebhookRejectReason } from "@karatos/core";
import { addDays, localDay } from "@karatos/retail";
import type { SupportReasoningStatus } from "./reasoning.js";
import { SELF_HOST_DB_HOST } from "./self-host.js";
import { scrubSupportText, supportLabel, type DeadLetterCount, type SupportDiagnostics } from "./support.js";
import { HISTORICAL_COMPLETE, type SkippedIntegration, type SyncStatus } from "./sync.js";
import { readThresholdSuggestions, THRESHOLD_DEFAULT_DAYS, type ThresholdSettings } from "./thresholds.js";
import { VERIFIABLE_SYSTEMS } from "./verify.js";
import { WEBHOOK_PATH_PREFIX, type WebhookRouteStatus } from "./webhooks.js";
import { PINGS_NOT_TAKEN } from "./pings.js";

/**
 * Go-live readiness: one answer to "is this instance ready to go live, and if
 * not, what's missing?". It reads only what the instance already has (its
 * settings as names and statuses, the sync runner's last runs, checkpoints,
 * dead-letter counts, which kinds of records are stored, scheduled
 * reasoning, the last sync verification's outcome, threshold suggestions and
 * webhook delivery health) and calls no vendor. Read-only: nothing here writes, syncs,
 * verifies or reasons. See docs/deployment/instances.md#going-live.
 */

export type ReadinessStatus = "pass" | "warn" | "fail" | "not_applicable";
export type ReadinessVerdict = "ready" | "ready_with_warnings" | "not_ready";
export type ReadinessArea = "settings" | "connector" | "dead_letters" | "department" | "reasoning" | "verify" | "thresholds" | "backups" | "retention" | "monitoring" | "reports";

export interface ReadinessCheck {
  /** Stable id, such as settings, connector.shopify.import or department.inventory. */
  id: string;
  area: ReadinessArea;
  /** The integration or department the check is about; null for the instance as a whole. */
  subject: string | null;
  status: ReadinessStatus;
  /** One line on why. */
  reason: string;
  /** What to do next; null when there is nothing to do. */
  nextStep: string | null;
  /** The time the check is about, such as the last sync, when there is one. */
  at?: string;
  /** Hours from `at` to when the report was made, to one decimal. */
  ageHours?: number;
  /** Which of a check's reasons this is, where one status has several, such as a webhook check's quiet or rejected. */
  code?: string;
  /** A report check's share of its inputs known, 0 to 1. */
  knownShare?: number;
  /** A report check's money value now, in cents, where it has one. */
  valueCents?: number;
}

export interface ReadinessReport {
  generatedAt: string;
  verdict: ReadinessVerdict;
  summary: Record<ReadinessStatus, number>;
  /** What to do, most pressing first: every failing check's step, then every warning's, each once. */
  nextSteps: string[];
  /** Steps left off nextSteps for length; each is still on its check. */
  moreSteps: number;
  checks: ReadinessCheck[];
  /**
   * The sales reports: how many are ready, their mean share of inputs known, and the next steps worth the most first.
   * Absent when no report is set up here. Each report's own check is in checks (area reports); GET /v1/readiness/reports
   * has every input.
   */
  reports?: ReadinessReportsSection;
}

/** The reports section of the readiness report. */
export interface ReadinessReportsSection {
  summary: Record<ReadinessStatus, number>;
  knownShare: number | null;
  nextSteps: { report: string; name: string; step: string; valueCents: number | null }[];
  reports: { id: string; name: string; status: ReadinessStatus; knownShare: number | null; valueCents: number | null; reason: string; nextStep: string | null }[];
}

/** One setting from the secrets manifest, by name and status only: never its value. */
export interface ReadinessSetting {
  name: string;
  /** missing covers a required setting that is empty, including one the setup tool would have generated. */
  status: "ok" | "missing" | "invalid" | "not_needed";
  required: boolean;
  /** Needed by the instance itself, rather than only by integrations. */
  instance: boolean;
  /** Enabled integrations it is a setting of. */
  integrations: string[];
}

/** An integration's webhook signing settings, and which of them are set. Names only. */
export interface ReadinessWebhookSecrets {
  names: string[];
  set: string[];
  /**
   * For an integration the webhook route can take: whether it takes this one's deliveries (receiving) or still
   * needs settings (missing, with their names). Absent for integrations the route doesn't take.
   */
  route?: ({ status: "receiving" } | { status: "missing"; missing: string[] }) & {
    /** The integration's webhooks are pings: they only say something changed and prompt an early sync. */
    ping?: true;
  };
}

/** What readiness learns about the settings at startup, from the manifest and the environment: names and statuses only. */
export interface ReadinessSetup {
  /** Null when the secrets manifest couldn't be read, so settings can't be checked. */
  settings: ReadinessSetting[] | null;
  /** By enabled integration id. */
  webhooks: Record<string, ReadinessWebhookSecrets>;
}

/** What GET /v1/readiness needs beyond what support status already has. */
export interface ReadinessOptions {
  setup: ReadinessSetup;
  /** True when ENABLED_DEPARTMENTS names departments; false when it is empty, which turns every department on. */
  departmentsExplicit: boolean;
  /** SYNC_INTERVAL_MINUTES. */
  syncIntervalMinutes: number;
  /** The database is the self-hosted stack's own Postgres (scripts/install.sh), not a Supabase project. */
  selfHosted: boolean;
  /** Where sync verification keeps each run's outcome. Absent: verification is reported as not set up. */
  verifyRuns?: VerifyRunStore;
  /** Where the operator's backup job records each finished backup. Absent: backups are reported as not kept here. */
  backupRuns?: BackupRunStore;
  /** BACKUP_MAX_AGE_HOURS: a last recorded backup older than this warns. Absent: READINESS_BACKUP_MAX_AGE_HOURS. */
  backupMaxAgeHours?: number;
  /** BACKUP_PROVIDER_MANAGED=on: the operator says the database host takes the backups, so none is recorded here. */
  backupsProviderManaged?: boolean;
  /** Webhook delivery health, which the route records. Absent: the webhook checks say only whether the route takes deliveries. */
  webhookHealth?: Pick<WebhookHealthStore, "readWebhookHealth">;
}

/** Everything one report is worked out from. */
export interface ReadinessSources extends ReadinessOptions {
  memory: Pick<MemoryStore, "getCheckpoint" | "recentSignals">;
  organizationId: string;
  timeZone: string;
  now: Date;
  /** Catalog integrations and whether this instance has their settings. */
  integrations: readonly IntegrationStatus[];
  enabledIntegrations: readonly string[];
  skipped: readonly SkippedIntegration[];
  syncStatus: readonly SyncStatus[];
  reasoning: SupportReasoningStatus | null;
  diagnostics: Pick<SupportDiagnostics, "deadLetterCounts">;
  /** Department ids the instance runs. */
  departments: readonly string[];
  retentionDays: number;
  /** Threshold calibration's settings. Absent: threshold suggestions are reported as not set up. */
  thresholds?: ThresholdSettings;
  /** SUPPORT_API_KEY is set, so the instance monitor can watch the instance. */
  supportKey: boolean;
  /** The reports' checks (report-readiness.ts) and their section. Absent: no report is set up, and none is checked. */
  reports?: { checks: readonly ReadinessCheck[]; section: ReadinessReportsSection };
}

/** What a delivery turned away for, in a sentence, and what usually fixes it. */
function rejectedReason(reason: WebhookRejectReason | null, name: string, signing: readonly string[]): { what: string; step: string } {
  switch (reason) {
    case "too_large":
      return { what: "too large to read", step: `check which events ${name} sends to the instance; the route reads at most its size cap, and the scheduled sync reads every change meanwhile` };
    case "rate_limited":
      return { what: "over the per-minute limit", step: `${name} is sending more than WEBHOOK_RATE_LIMIT_PER_MINUTE allows; raise it, or narrow the events ${name} sends` };
    case "processing_failed":
      return { what: "signed correctly but couldn't be used", step: "check the dead letters and the host's logs for the error class; the scheduled sync reads every change meanwhile" };
    default:
      return {
        what: "unsigned or wrongly signed, which usually means a wrong signing secret",
        step: `check that ${signing.length ? list(signing) : `${name}'s signing setting`} matches the secret in ${name}'s webhook settings, then restart`,
      };
  }
}

/**
 * A receiving webhook check, with what delivery health says: a warning when recent deliveries were all turned away,
 * or when none has been accepted for READINESS_WEBHOOK_QUIET_DAYS; otherwise the pass, with when one was last
 * accepted. Times, counts and categories only.
 */
function deliveryCheck(
  base: ReadinessCheck,
  o: { name: string; path: string; signing: readonly string[]; health: ConnectorFacts["webhooks"]; now: Date; ping: boolean },
): ReadinessCheck {
  if (o.health === undefined) return base;
  if (o.health === null) return { ...base, reason: `${base.reason}; delivery health couldn't be read` };
  const r = o.health.record;
  const what = o.ping ? "ping" : "delivery";
  const counts = r?.last24h;
  if (r && counts && counts.accepted === 0 && counts.rejected >= READINESS_WEBHOOK_REJECTED_MIN) {
    const { what: why, step } = rejectedReason(r.lastRejectedReason, o.name, o.signing);
    return {
      ...check("connector", base.id, base.subject, "warn", `all ${counts.rejected} of ${o.name}'s ${what === "ping" ? "pings" : "deliveries"} in the last 24 hours were turned away, the last ${why}`, step, r.lastRejectedAt ? age(r.lastRejectedAt, o.now) : undefined),
      code: `rejected_${r.lastRejectedReason ?? "unauthorized"}`,
    };
  }
  const since = r?.lastAcceptedAt ?? r?.receivingSince ?? null;
  if (since !== null && o.now.getTime() - Date.parse(since) > READINESS_WEBHOOK_QUIET_DAYS * 24 * HOUR_MS) {
    const reason = r?.lastAcceptedAt
      ? `no ${o.name} ${what} has been accepted for more than ${READINESS_WEBHOOK_QUIET_DAYS} days; the last was ${ago(r.lastAcceptedAt, o.now)}`
      : `no ${o.name} ${what} has been accepted in the ${READINESS_WEBHOOK_QUIET_DAYS} days and more since the route started taking them`;
    return {
      ...check(
        "connector",
        base.id,
        base.subject,
        "warn",
        `${reason}; the scheduled sync still reads every change`,
        `check that PUBLIC_BASE_URL${o.path} is registered with ${o.name}, and that ${o.name}'s own delivery log shows no failures`,
        r?.lastAcceptedAt ? age(r.lastAcceptedAt, o.now) : undefined,
      ),
      code: "quiet",
    };
  }
  if (r?.lastAcceptedAt) return { ...base, reason: `${base.reason}; the last was accepted ${ago(r.lastAcceptedAt, o.now)}`, ...age(r.lastAcceptedAt, o.now) };
  return { ...base, reason: `${base.reason}; none has arrived yet` };
}

/** Dead letters from one source at or above this count fail the check; fewer, but some, warn. */
export const READINESS_DEAD_LETTER_LIMIT = 100;
/** A connector whose last successful sync is older than this, or two intervals when that is longer, is behind. */
export const READINESS_SYNC_STALE_HOURS = 24;
/** Failed scheduled reasoning runs in a row that fail the check. */
export const READINESS_REASONING_FAILURES = 3;
/** The most steps nextSteps lists. */
export const READINESS_MAX_STEPS = 10;
/** A webhook route taking deliveries that has accepted none for this many days warns: the vendor may not be sending them. */
export const READINESS_WEBHOOK_QUIET_DAYS = 7;
/** At least this many deliveries turned away in the last 24 hours, with none accepted, warns: often a wrong signing secret. */
export const READINESS_WEBHOOK_REJECTED_MIN = 3;
/** A last recorded backup older than this many hours warns, unless BACKUP_MAX_AGE_HOURS says otherwise: a day's backup, with two hours' slack. */
export const READINESS_BACKUP_MAX_AGE_HOURS = 26;
/** Store days the suggested verify-sync command covers, ending yesterday. */
export const READINESS_VERIFY_DAYS = 14;

/**
 * What each department's rules need before they can raise anything: one or
 * more needs, each met by any one of its signal kinds. A test checks every
 * department the instance can run is listed.
 */
export const DEPARTMENT_DATA_NEEDS: Readonly<Record<string, readonly { label: string; kinds: readonly string[] }[]>> = {
  sales: [{ label: "sales", kinds: ["sale.line"] }],
  inventory: [
    { label: "stock", kinds: ["inventory.received", "inventory.stock_level", "inventory.adjusted", "inventory.tray_counted"] },
    { label: "sales", kinds: ["sale.line"] },
  ],
  clienteling: [{ label: "customers or conversations", kinds: ["customer.profile", "sale.customer_purchase", "contact.call", "contact.message"] }],
  repairs: [{ label: "repair tickets", kinds: ["repair.ticket"] }],
  custom_orders: [{ label: "custom orders", kinds: ["custom.order"] }],
  appraisals: [{ label: "appraisals", kinds: ["appraisal.completed"] }],
  buying: [{ label: "memos, purchase orders or supplier invoices", kinds: ["memo.open", "po.open", "supplier.line", "watch.offer"] }],
  metals: [{ label: "metal prices", kinds: ["metal.price"] }],
  marketing: [{ label: "campaigns", kinds: ["campaign.sent"] }],
  finance: [{ label: "bank or books", kinds: ["bank.transaction", "bank.balance", "receivable.invoice", "payout.record", "payroll.run"] }],
  compliance: [{ label: "cash sales, supplier invoices or gold purchases", kinds: ["payment.cash_received", "supplier.line", "gold_purchase", "compliance.form_8300_filing"] }],
  bench: [{ label: "bench jobs", kinds: ["bench.job", "bench.stage"] }],
  production: [{ label: "bench jobs", kinds: ["bench.job", "bench.stage"] }],
};

/** A manifest setting that signs or verifies an integration's webhooks (a webhook URL is a setting, not a secret). */
const WEBHOOK_SECRET = /(WEBHOOK|SIGNING|SIGNATURE|VERIFIER|VERIFICATION)/;

/**
 * Reads the settings once at startup: each manifest entry the instance or an
 * enabled integration uses, with its status, and each enabled integration's
 * webhook signing settings. Names and statuses only; no value leaves here.
 */
export function readinessSetup(
  manifest: SecretsManifest | null,
  env: Readonly<Record<string, string | undefined>>,
  enabledIntegrations: readonly string[],
  route: WebhookRouteStatus = { receiving: [], skipped: [] },
): ReadinessSetup {
  const enabled = [...new Set(enabledIntegrations)];
  const webhooks: Record<string, ReadinessWebhookSecrets> = {};
  // What the webhook route takes, worked out at startup from the same settings.
  const ping = (id: string) => (route.pings?.includes(id) ? { ping: true as const } : {});
  for (const id of route.receiving) webhooks[id] = { names: [], set: [], route: { status: "receiving", ...ping(id) } };
  for (const { id, missing } of route.skipped) webhooks[id] = { names: [], set: [], route: { status: "missing", missing: [...missing], ...ping(id) } };
  if (!manifest) return { settings: null, webhooks };
  const plan = planSecrets(manifest, { ...env }, { purposes: ["instance", "migrations"], integrations: enabled });
  const settings: ReadinessSetting[] = [];
  manifest.entries.forEach((entry, i) => {
    const item = plan.items[i]!;
    const integrations = entry.requiredFor.filter((p) => p.startsWith("integration:")).map((p) => p.slice("integration:".length)).filter((id) => enabled.includes(id));
    const instance = entry.requiredFor.some((p) => p === "instance" || p === "migrations");
    if (!instance && integrations.length === 0) return;
    const status = item.status === "will_generate" ? "missing" : item.status;
    settings.push({ name: entry.name, status, required: item.required, instance, integrations });
    if (WEBHOOK_SECRET.test(entry.name) && !entry.name.endsWith("_URL")) {
      for (const id of integrations) {
        webhooks[id] ??= { names: [], set: [] };
        webhooks[id].names.push(entry.name);
        if (env[entry.name]) webhooks[id].set.push(entry.name);
      }
    }
  });
  return { settings, webhooks };
}

/** True when the database URL points at the self-hosted stack's own Postgres service. */
export function isSelfHostedDatabase(url: string): boolean {
  try {
    return new URL(url).hostname === SELF_HOST_DB_HOST;
  } catch {
    return false;
  }
}

const HOUR_MS = 3_600_000;

function age(at: string, now: Date): { at: string; ageHours: number } {
  return { at, ageHours: Math.round(((now.getTime() - Date.parse(at)) / HOUR_MS) * 10) / 10 };
}

/** "3 hours ago", "2 days ago". */
function ago(at: string, now: Date): string {
  const minutes = Math.max(0, Math.floor((now.getTime() - Date.parse(at)) / 60_000));
  if (minutes < 60) return minutes <= 1 ? "just now" : `${minutes} minutes ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  return `${Math.floor(hours / 24)} days ago`;
}

const list = (names: readonly string[]) => names.join(", ");

/** Up to three built integrations that feed a department, for its next step. */
function feeders(department: string): string[] {
  const ids = department === "bench" || department === "production" ? [department, "manufacturing"] : [department];
  return INTEGRATIONS.filter((i) => i.status === "built" && i.departments.some((d) => ids.includes(d))).slice(0, 3).map((i) => i.name);
}

function check(area: ReadinessArea, id: string, subject: string | null, status: ReadinessStatus, reason: string, nextStep: string | null, when?: { at: string; ageHours: number }): ReadinessCheck {
  return { id, area, subject, status, reason, nextStep, ...(when ?? {}) };
}

function settingsCheck(settings: readonly ReadinessSetting[] | null): ReadinessCheck {
  if (!settings) {
    return check("settings", "settings", null, "not_applicable", "the secrets manifest isn't shipped with this instance, so its settings can't be checked here", "run npm run secrets:plan -- --json with the instance's settings to check them");
  }
  const own = settings.filter((s) => s.instance);
  const missing = own.filter((s) => s.required && s.status === "missing").map((s) => s.name);
  const invalid = own.filter((s) => s.status === "invalid").map((s) => s.name);
  const step = "set them in the host's secret store and restart; npm run secrets:plan -- --json says where to find each";
  if (missing.length || own.some((s) => s.required && s.status === "invalid")) {
    const parts = [...(missing.length ? [`missing ${list(missing)}`] : []), ...(invalid.length ? [`not in the expected form: ${list(invalid)}`] : [])];
    return check("settings", "settings", null, "fail", `the instance's own settings are incomplete: ${parts.join("; ")}`, step);
  }
  if (invalid.length) return check("settings", "settings", null, "warn", `optional settings not in the expected form: ${list(invalid)}`, step);
  return check("settings", "settings", null, "pass", `every setting the instance needs is set and in the expected form (${own.filter((s) => s.status === "ok").length} set)`, null);
}

interface ConnectorFacts {
  id: string;
  catalog: IntegrationStatus | undefined;
  skipped: string | undefined;
  /** When the historical import finished, from its checkpoint. */
  importedAt: string | null;
  lastSync: SyncStatus | undefined;
  deadLetters: DeadLetterCount[];
  /** Webhook delivery health: undefined when it isn't kept here, null when it couldn't be read, else this integration's record or null. */
  webhooks?: { record: WebhookHealthRecord | null } | null;
}

function connectorChecks(f: ConnectorFacts, sources: ReadinessSources): ReadinessCheck[] {
  const { id } = f;
  const { now } = sources;
  const name = f.catalog?.name ?? id;
  const checks: ReadinessCheck[] = [];
  const own = (sources.setup.settings ?? []).filter((s) => s.integrations.includes(id));
  const invalid = own.filter((s) => s.status === "invalid").map((s) => s.name);
  const missing = own.filter((s) => s.required && s.status === "missing").map((s) => s.name);
  const settingsStep = `add ${name}'s settings to the host's secret store and restart; docs/integrations.md lists them`;

  // Settings: whether it can sync at all.
  if (f.skipped !== undefined) {
    const reason = f.skipped === "no connector to sync yet" ? `${name} has no connector KaratOS can sync yet` : `${name} isn't syncing: ${f.skipped}`;
    const step = f.skipped === "no connector to sync yet" ? `take ${id} out of ENABLED_INTEGRATIONS, or bring its data in another way` : settingsStep;
    checks.push(check("connector", `connector.${id}.settings`, id, "fail", reason, step));
  } else if (invalid.length) {
    checks.push(check("connector", `connector.${id}.settings`, id, "warn", `${name} is syncing, but ${list(invalid)} isn't in the expected form`, `check ${list(invalid)} against docs/integrations.md`));
  } else if (missing.length) {
    checks.push(check("connector", `connector.${id}.settings`, id, "warn", `${name} is syncing, but ${list(missing)} isn't set`, settingsStep));
  } else {
    checks.push(check("connector", `connector.${id}.settings`, id, "pass", `${name} has its settings and is syncing`, null));
  }

  const syncing = f.skipped === undefined;
  const interval = sources.syncIntervalMinutes;

  // Historical import.
  if (!syncing) {
    checks.push(check("connector", `connector.${id}.import`, id, "not_applicable", `${name} isn't syncing, so its history hasn't been imported`, null));
  } else if (f.importedAt) {
    checks.push(check("connector", `connector.${id}.import`, id, "pass", `${name}'s historical import finished ${ago(f.importedAt, now)}`, null, age(f.importedAt, now)));
  } else {
    const failed = f.lastSync?.mode === "historical" && f.lastSync.outcome === "failed";
    checks.push(
      check(
        "connector",
        `connector.${id}.import`,
        id,
        "fail",
        failed ? `${name}'s historical import hasn't finished; its last attempt failed: ${scrubSupportText(f.lastSync!.error ?? "no error recorded")}` : `${name}'s historical import hasn't finished yet; it runs every sync round until it does`,
        failed ? `fix what stops ${name}'s import (check its credentials and the vendor's status page); it resumes from its checkpoint` : `wait for ${name}'s historical import to finish, then check again`,
        f.lastSync ? age(f.lastSync.finishedAt, now) : undefined,
      ),
    );
  }

  // Recent sync.
  const staleHours = Math.max(READINESS_SYNC_STALE_HOURS, (2 * interval) / 60);
  if (!syncing) {
    checks.push(check("connector", `connector.${id}.sync`, id, "not_applicable", `${name} isn't syncing`, null));
  } else if (!f.lastSync) {
    checks.push(check("connector", `connector.${id}.sync`, id, "warn", `${name} hasn't finished a sync since the instance started; it syncs every ${interval} minutes`, `wait for ${name}'s first sync round to finish, then check again`));
  } else if (f.lastSync.outcome === "failed") {
    checks.push(
      check(
        "connector",
        `connector.${id}.sync`,
        id,
        "fail",
        `${name}'s last sync failed ${ago(f.lastSync.finishedAt, now)}: ${scrubSupportText(f.lastSync.error ?? "no error recorded")}`,
        `check ${name}'s credentials and the vendor's status page; the next round retries from its checkpoint`,
        age(f.lastSync.finishedAt, now),
      ),
    );
  } else if (now.getTime() - Date.parse(f.lastSync.finishedAt) > staleHours * HOUR_MS) {
    checks.push(
      check("connector", `connector.${id}.sync`, id, "warn", `${name} last synced ${ago(f.lastSync.finishedAt, now)}, more than ${staleHours} hours ago`, `check that syncing is running (SYNC_INTERVAL_MINUTES) and ${name} is answering`, age(f.lastSync.finishedAt, now)),
    );
  } else {
    const counts = f.lastSync.report ? `, ${f.lastSync.report.ingested} new` : "";
    checks.push(check("connector", `connector.${id}.sync`, id, "pass", `${name} synced ${ago(f.lastSync.finishedAt, now)} (${f.lastSync.mode}${counts})`, null, age(f.lastSync.finishedAt, now)));
  }

  checks.push(deadLetterCheck(`connector.${id}.dead_letters`, id, name, f.deadLetters));

  // Webhooks: taken at /v1/webhooks/<id> for the integrations the route adapts, once their settings are set.
  const spec = INTEGRATIONS.find((i) => i.id === id);
  const secrets = sources.setup.webhooks[id];
  const path = `${WEBHOOK_PATH_PREFIX}${id}`;
  const notTaken = Object.hasOwn(PINGS_NOT_TAKEN, id) ? PINGS_NOT_TAKEN[id] : undefined;
  if (secrets?.route?.status === "receiving" && secrets.route.ping) {
    checks.push(
      deliveryCheck(
        check("connector", `connector.${id}.webhooks`, id, "pass", `${name}'s pings are taken at ${path}, each checked against its signature, and prompt an early incremental sync; the scheduled sync still reads every change`, null),
        { name, path, signing: secrets.names, health: f.webhooks, now, ping: true },
      ),
    );
  } else if (secrets?.route?.status === "missing" && secrets.route.ping && !secrets.set.length) {
    const needs = list(secrets.route.missing);
    checks.push(
      check("connector", `connector.${id}.webhooks`, id, "not_applicable", `${name}'s pings aren't set up (${needs} isn't set); the scheduled sync reads every change`, `to have ${name}'s pings prompt an early sync, set ${needs} and register PUBLIC_BASE_URL${path} with ${name}`),
    );
  } else if (secrets?.route?.status === "receiving") {
    checks.push(
      deliveryCheck(check("connector", `connector.${id}.webhooks`, id, "pass", `${name}'s webhooks are taken at ${path}, each checked against its signature`, null), {
        name,
        path,
        signing: secrets.names,
        health: f.webhooks,
        now,
        ping: false,
      }),
    );
  } else if (secrets?.route?.status === "missing" && secrets.set.length) {
    const needs = list(secrets.route.missing);
    checks.push(
      check("connector", `connector.${id}.webhooks`, id, "warn", `${list(secrets.set)} is set, but ${name}'s webhooks are answered 404 until ${needs} is set too; the scheduled sync reads every change meanwhile`, `set ${needs}, or point ${name}'s webhooks away from the instance`),
    );
  } else if (secrets?.route?.status === "missing") {
    const needs = list(secrets.route.missing);
    checks.push(check("connector", `connector.${id}.webhooks`, id, "not_applicable", `${name}'s webhooks aren't set up (${needs} isn't set); the scheduled sync reads every change`, `to take ${name}'s webhooks, set ${needs} and register PUBLIC_BASE_URL${path} with ${name}`));
  } else if (notTaken !== undefined) {
    checks.push(check("connector", `connector.${id}.webhooks`, id, "not_applicable", `the instance doesn't take ${name}'s pings: ${notTaken}; the scheduled sync reads every change`, null));
  } else if (!spec?.webhooks) {
    checks.push(check("connector", `connector.${id}.webhooks`, id, "not_applicable", `${name} doesn't send webhooks KaratOS uses; the scheduled sync reads every change`, null));
  } else if (!secrets?.names.length) {
    checks.push(check("connector", `connector.${id}.webhooks`, id, "not_applicable", `no webhook signing setting is listed for ${name}; the scheduled sync reads every change`, null));
  } else {
    // The route doesn't take this integration's webhooks: a signing setting alone changes nothing.
    checks.push(check("connector", `connector.${id}.webhooks`, id, "not_applicable", `the instance doesn't take ${name}'s webhooks; the scheduled sync reads every change`, null));
  }
  return checks;
}

function deadLetterCheck(checkId: string, subject: string | null, what: string, rows: readonly DeadLetterCount[]): ReadinessCheck {
  const total = rows.reduce((n, r) => n + r.count, 0);
  if (total === 0) return check("dead_letters", checkId, subject, "pass", `no dead letters from ${what}`, null);
  const reasons = new Map<string, number>();
  for (const r of rows) reasons.set(supportLabel(r.reason), (reasons.get(supportLabel(r.reason)) ?? 0) + r.count);
  const top = [...reasons.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3).map(([reason, n]) => `${reason} ${n}`);
  const status = total >= READINESS_DEAD_LETTER_LIMIT ? "fail" : "warn";
  return check(
    "dead_letters",
    checkId,
    subject,
    status,
    `${total} dead letter${total === 1 ? "" : "s"} from ${what}${status === "fail" ? ` (limit ${READINESS_DEAD_LETTER_LIMIT})` : ""}; most: ${top.join(", ")}`,
    `look at ${what}'s dead letters by reason (GET /v1/support/status): a connector or sender is passing input the instance can't take`,
  );
}

/** When rules last finished a run, or null when they never have. */
function lastSucceeded(reasoning: SupportReasoningStatus | null): string | null {
  if (!reasoning) return null;
  if (reasoning.lastSucceededAt) return reasoning.lastSucceededAt;
  return reasoning.lastRun?.outcome === "succeeded" ? reasoning.lastRun.finishedAt : null;
}

function reasoningCheck(reasoning: SupportReasoningStatus | null, now: Date): ReadinessCheck {
  const run = (step: string) => `${step}; POST /v1/reason runs the rules now`;
  if (!reasoning) return check("reasoning", "reasoning", null, "not_applicable", "scheduled reasoning isn't reported on this instance", null);
  const succeeded = lastSucceeded(reasoning);
  const when = succeeded ? age(succeeded, now) : undefined;
  if (reasoning.consecutiveFailures >= READINESS_REASONING_FAILURES) {
    return check("reasoning", "reasoning", null, "fail", `the last ${reasoning.consecutiveFailures} reasoning runs failed${reasoning.lastRun?.error ? ` (${reasoning.lastRun.error})` : ""}`, "check the host's logs for the reasoning error; it retries at the next trigger", when);
  }
  if (!succeeded) {
    return check("reasoning", "reasoning", null, "fail", "the rules haven't finished a run yet", run("they run after the first sync round that brings events, or within REASON_INTERVAL_MINUTES"));
  }
  if (!reasoning.scheduled) {
    return check("reasoning", "reasoning", null, "warn", `scheduled reasoning is off (REASON_SCHEDULE=off); the rules last ran ${ago(succeeded, now)}`, "set REASON_SCHEDULE=on so findings stay fresh on their own, or keep calling POST /v1/reason", when);
  }
  const staleMs = Math.max(3 * (reasoning.intervalMinutes ?? 60) * 60_000, HOUR_MS);
  if (now.getTime() - Date.parse(succeeded) > staleMs) {
    return check("reasoning", "reasoning", null, "warn", `the rules last finished a run ${ago(succeeded, now)}, more than three intervals ago`, run("check REASON_INTERVAL_MINUTES and the host's logs for reasoning runs"), when);
  }
  if (reasoning.consecutiveFailures > 0) {
    return check("reasoning", "reasoning", null, "warn", `the last ${reasoning.consecutiveFailures} reasoning run${reasoning.consecutiveFailures === 1 ? "" : "s"} failed; the rules last finished ${ago(succeeded, now)}`, "check the host's logs for the reasoning error; it retries at the next trigger", when);
  }
  return check("reasoning", "reasoning", null, "pass", `scheduled reasoning is on, every ${reasoning.intervalMinutes} minutes at most; the rules last finished ${ago(succeeded, now)}`, null, when);
}

interface DepartmentFacts {
  id: string;
  /** Each need, with when its newest stored record was observed, or null when none is stored. */
  needs: { label: string; latest: string | null }[];
}

function departmentChecks(facts: readonly DepartmentFacts[], sources: ReadinessSources): ReadinessCheck[] {
  const ran = lastSucceeded(sources.reasoning);
  const checks = facts.map((d): ReadinessCheck => {
    const id = `department.${d.id}`;
    if (!d.needs.length) return check("department", id, d.id, "not_applicable", `${d.id} has no data needs KaratOS knows`, null);
    const lacking = d.needs.filter((n) => n.latest === null).map((n) => n.label);
    if (lacking.length) {
      const such = feeders(d.id);
      const step = `connect a system that sends ${d.id} its ${lacking.join(" and ")}${such.length ? ` (such as ${such.join(", ")})` : ""}, or take ${d.id} out of ENABLED_DEPARTMENTS`;
      return check("department", id, d.id, sources.departmentsExplicit ? "fail" : "warn", `${d.id} is on but has no ${lacking.join(" or ")} yet, so its rules can't raise anything`, step);
    }
    const have = d.needs.map((n) => `${n.label} (newest from ${ago(n.latest!, sources.now)})`).join(" and ");
    if (!ran) return check("department", id, d.id, "warn", `${d.id} has ${have}, but the rules haven't run over it yet`, "wait for the next reasoning run, or call POST /v1/reason");
    return check("department", id, d.id, "pass", `${d.id} has ${have}; the rules last ran ${ago(ran, sources.now)}`, null, age(ran, sources.now));
  });
  const fed = facts.filter((d) => d.needs.length && d.needs.every((n) => n.latest !== null)).length;
  const summary =
    facts.length === 0
      ? check("department", "departments", null, "fail", "no department is turned on", "set ENABLED_DEPARTMENTS to the departments this business uses, or leave it empty for all of them")
      : fed === 0
        ? check("department", "departments", null, "fail", `none of the ${facts.length} departments turned on has the data its rules need`, "connect the systems that hold the business's sales, stock and books")
        : check("department", "departments", null, "pass", `${fed} of ${facts.length} departments turned on have the data their rules need`, null);
  return [summary, ...checks];
}

function verifyCheck(run: SavedVerifyRun | null, sources: ReadinessSources): ReadinessCheck {
  const verifiable = sources.enabledIntegrations.filter((id) => Object.hasOwn(VERIFIABLE_SYSTEMS, id));
  if (!sources.verifyRuns) return check("verify", "verify", null, "not_applicable", "sync verification results aren't kept on this instance", null);
  if (!verifiable.length) return check("verify", "verify", null, "not_applicable", `none of the systems turned on can be verified yet (${Object.keys(VERIFIABLE_SYSTEMS).join(", ")} can)`, null);
  const today = localDay(sources.now.getTime(), sources.timeZone);
  const command = `INSTANCE_API_KEY=... npm run verify-sync -- --url https://<instance-host> --from ${addDays(today, -READINESS_VERIFY_DAYS)} --to ${addDays(today, -1)}`;
  if (!run) return check("verify", "verify", null, "warn", `sync verification hasn't been run, so nothing shows ${verifiable.join(", ")} match their own numbers`, `once the historical imports finish, run ${command}`);
  const when = age(run.generatedAt, sources.now);
  const period = `${run.startDay} to ${run.endDay}`;
  const named = (status: string) => run.systems.filter((s) => s.status === status).map((s) => s.system);
  if (run.summary.mismatch > 0) {
    return check("verify", "verify", null, "fail", `the last sync verification (${ago(run.generatedAt, sources.now)}, ${period}) found ${named("mismatch").join(", ")} out of step with the source`, `run it again for the ids it lists (${command}) and resolve each missing or extra record`, when);
  }
  if (run.summary.unavailable > 0) {
    return check("verify", "verify", null, "warn", `the last sync verification (${ago(run.generatedAt, sources.now)}, ${period}) couldn't check ${named("unavailable").join(", ")}`, `see why in its output, fix that, and run it again: ${command}`, when);
  }
  if (run.summary.match === 0) return check("verify", "verify", null, "warn", `the last sync verification (${period}) checked no system`, `run ${command}`, when);
  return check("verify", "verify", null, "pass", `the last sync verification (${ago(run.generatedAt, sources.now)}, ${period}) matched ${named("match").join(", ")}`, null, when);
}

async function thresholdCheck(sources: ReadinessSources): Promise<ReadinessCheck> {
  if (!sources.thresholds) return check("thresholds", "thresholds", null, "not_applicable", "threshold calibration isn't set up on this instance", null);
  const report = await readThresholdSuggestions(sources.memory, sources.organizationId, sources.thresholds, sources.now.toISOString(), THRESHOLD_DEFAULT_DAYS);
  const made = report.suggestions.filter((s) => s.change !== null);
  const differ = made.filter((s) => s.change === "raise" || s.change === "lower");
  if (!made.length) {
    return check("thresholds", "thresholds", null, "not_applicable", `not enough history in the last ${THRESHOLD_DEFAULT_DAYS} days to suggest any threshold (each needs ${report.minimumSample} observations)`, null);
  }
  if (differ.length) {
    return check(
      "thresholds",
      "thresholds",
      null,
      "warn",
      `${differ.length} of ${made.length} threshold suggestions differ from the current settings (${differ.filter((s) => s.change === "raise").length} higher, ${differ.filter((s) => s.change === "lower").length} lower)`,
      "review them at GET /v1/thresholds/suggestions (npm run thresholds); keeping your own values is fine",
    );
  }
  return check("thresholds", "thresholds", null, "pass", `the store's history agrees with the current settings on all ${made.length} thresholds it can suggest`, null);
}

/** "1.2 GB", "340 MB", "12 kB", "800 bytes". */
function size(bytes: number): string {
  for (const [unit, scale] of [["GB", 1e9], ["MB", 1e6], ["kB", 1e3]] as const) {
    if (bytes >= scale) return `${Math.round((bytes / scale) * 10) / 10} ${unit}`;
  }
  return `${bytes} bytes`;
}

function backupsCheck(latest: SavedBackupRun | null, sources: ReadinessSources): ReadinessCheck {
  if (sources.backupsProviderManaged) {
    return check("backups", "backups", null, "pass", "provider-managed: BACKUP_PROVIDER_MANAGED=on says the database host takes the backups, so the instance doesn't record its own", null);
  }
  if (!sources.backupRuns) return check("backups", "backups", null, "not_applicable", "backup records aren't kept on this instance", null);
  const record = sources.selfHosted
    ? "run scripts/install.sh backup on a schedule (cron, say), which records each dump it reads back, and copy each dump off the machine"
    : "have the backup job run npm run backup:record after each backup it reads back, or set BACKUP_PROVIDER_MANAGED=on if the database host takes the backups (check its plan does)";
  if (!latest) return check("backups", "backups", null, "fail", "no backup has been recorded, so nothing shows the business's data could be restored", record);
  const when = age(latest.completedAt, sources.now);
  const maxHours = sources.backupMaxAgeHours ?? READINESS_BACKUP_MAX_AGE_HOURS;
  const what = `the last recorded backup (${ago(latest.completedAt, sources.now)}, ${size(latest.sizeBytes)})`;
  if (sources.now.getTime() - Date.parse(latest.completedAt) > maxHours * HOUR_MS) {
    return check("backups", "backups", null, "warn", `${what} is more than ${maxHours} hours old (BACKUP_MAX_AGE_HOURS)`, `check the backup job is still running; ${record}`, when);
  }
  if (!latest.verified) {
    return check(
      "backups",
      "backups",
      null,
      "warn",
      `${what} wasn't read back before it was recorded, so nothing shows it restores`,
      "read each dump back (pg_restore --list) before recording it, and record it with --verified; scripts/install.sh backup does both",
      when,
    );
  }
  const where = latest.location === "off_machine" ? "kept off the database's machine" : "kept on the database's machine only, so copy it off too";
  return check("backups", "backups", null, "pass", `${what} was read back and is ${where}`, null, when);
}

function retentionCheck(sources: ReadinessSources): ReadinessCheck {
  return check("retention", "retention", null, "pass", `raw vendor data is cleared after ${sources.retentionDays} days (RAW_RETENTION_DAYS); facts, signals, source references and the few fields the long-window reports read (DURABLE_FIELDS) stay`, null);
}

function monitoringCheck(sources: ReadinessSources): ReadinessCheck {
  if (sources.supportKey) return check("monitoring", "monitoring", null, "pass", "a support key is set, so the instance monitor can watch this instance without seeing its data", null);
  return check(
    "monitoring",
    "monitoring",
    null,
    "warn",
    "no SUPPORT_API_KEY is set, so nothing outside the instance can watch it without the instance key",
    "generate one with npm run secrets:setup -- --generate-only --purposes core,instance,migrations,support, set SUPPORT_API_KEY, restart and add the instance to the monitor (docs/monitoring.md)",
  );
}

/** The verdict, counts and ordered next steps for a list of checks. */
export function summarizeReadiness(checks: readonly ReadinessCheck[], generatedAt: string): ReadinessReport {
  const summary: Record<ReadinessStatus, number> = { pass: 0, warn: 0, fail: 0, not_applicable: 0 };
  for (const c of checks) summary[c.status]++;
  const verdict: ReadinessVerdict = summary.fail ? "not_ready" : summary.warn ? "ready_with_warnings" : "ready";
  const steps: string[] = [];
  for (const status of ["fail", "warn"] as const) {
    for (const c of checks) if (c.status === status && c.nextStep !== null && !steps.includes(c.nextStep)) steps.push(c.nextStep);
  }
  return { generatedAt, verdict, summary, nextSteps: steps.slice(0, READINESS_MAX_STEPS), moreSteps: Math.max(0, steps.length - READINESS_MAX_STEPS), checks: [...checks] };
}

/** Reads what the instance has and works out the report. Read-only, and no vendor is called. */
export async function readReadiness(sources: ReadinessSources): Promise<ReadinessReport> {
  const { memory, organizationId, now } = sources;
  const enabled = [...new Set(sources.enabledIntegrations)];
  const [deadLetters, verifyRun, backupRun, imports, departments, thresholds, webhookHealth] = await Promise.all([
    sources.diagnostics.deadLetterCounts(organizationId),
    sources.verifyRuns ? sources.verifyRuns.latestVerifyRun(organizationId) : Promise.resolve(null),
    sources.backupRuns && !sources.backupsProviderManaged ? sources.backupRuns.latestBackupRun(organizationId) : Promise.resolve(null),
    // A connector's source is its integration id, which its historical import checkpoint is kept under.
    Promise.all(enabled.map((id) => memory.getCheckpoint(organizationId, id, HISTORICAL_COMPLETE))),
    Promise.all(
      [...new Set(sources.departments)].map(async (id): Promise<DepartmentFacts> => ({
        id,
        needs: await Promise.all(
          (DEPARTMENT_DATA_NEEDS[id] ?? []).map(async (need) => ({ label: need.label, latest: (await memory.recentSignals(organizationId, 1, need.kinds)).at(-1)?.observedAt ?? null })),
        ),
      })),
    ),
    thresholdCheck(sources),
    // Delivery health only adds to the webhook checks: when it can't be read, they say so and the report still stands.
    sources.webhookHealth ? sources.webhookHealth.readWebhookHealth(organizationId, now).catch(() => null) : Promise.resolve(undefined),
  ]);

  const skipped = new Map(sources.skipped.map((s) => [s.id, s.reason]));
  const runs = new Map(sources.syncStatus.map((s) => [s.id, s]));
  const checks: ReadinessCheck[] = [settingsCheck(sources.setup.settings)];
  if (!enabled.length) {
    checks.push(check("connector", "connectors", null, "fail", "no system is connected: ENABLED_INTEGRATIONS is empty", "add the business's systems to ENABLED_INTEGRATIONS with their settings (npm run secrets:setup walks through them) and restart"));
  }
  enabled.forEach((id, i) => {
    checks.push(
      ...connectorChecks(
        {
          id,
          catalog: sources.integrations.find((c) => c.id === id),
          skipped: skipped.get(id),
          importedAt: imports[i] ?? null,
          lastSync: runs.get(id),
          deadLetters: deadLetters.filter((d) => d.source === id),
          ...(webhookHealth === undefined ? {} : { webhooks: webhookHealth === null ? null : { record: webhookHealth.find((h) => h.integration === id) ?? null } }),
        },
        sources,
      ),
    );
  });
  checks.push(deadLetterCheck("dead_letters", null, enabled.length ? "other sources" : "any source", deadLetters.filter((d) => d.source === null || !enabled.includes(d.source))));
  checks.push(...departmentChecks(departments, sources));
  checks.push(reasoningCheck(sources.reasoning, now), verifyCheck(verifyRun, sources), thresholds, backupsCheck(backupRun, sources), retentionCheck(sources), monitoringCheck(sources));
  // The reports only ever warn, unless one of their own settings isn't in its expected form.
  if (sources.reports?.checks.length) checks.push(...sources.reports.checks);
  const report = summarizeReadiness(checks, now.toISOString());
  return sources.reports?.checks.length ? { ...report, reports: sources.reports.section } : report;
}

/**
 * One check as the support key sees it, on GET /v1/support/status?readiness=1: its id, its status and a fixed
 * phrase for that kind of check and status. Never the report's own reason or next step, which can name settings,
 * counts, times, vendor errors and commands.
 */
export interface SupportReadinessCheck {
  id: string;
  status: ReadinessStatus;
  reason: string;
}

/** The readiness report cut down for the support key: verdict, counts and each check's id, status and fixed phrase. */
export interface SupportReadiness {
  generatedAt: string;
  verdict: ReadinessVerdict;
  summary: Record<ReadinessStatus, number>;
  checks: SupportReadinessCheck[];
}

type Phrases = Partial<Record<ReadinessStatus, string>>;

const DEAD_LETTER_PHRASES: Phrases = { pass: "no dead letters", warn: "some dead letters", fail: "dead letters at or over the limit" };

/**
 * The phrase the support key sees for each kind of check (its id with the subject as *) and status. Each is fixed
 * text: nothing from the instance's settings, records or vendors goes into it.
 */
export const SUPPORT_READINESS_PHRASES: Readonly<Record<string, Phrases>> = {
  settings: { pass: "the instance's own settings are set", warn: "an optional setting isn't in the expected form", fail: "a required setting is missing or not in the expected form", not_applicable: "settings can't be checked on this instance" },
  connectors: { fail: "no system is connected" },
  "connector.*.settings": { pass: "has its settings and is syncing", warn: "is syncing, but a setting is missing or not in the expected form", fail: "isn't syncing" },
  "connector.*.import": { pass: "historical import finished", fail: "historical import hasn't finished", not_applicable: "isn't syncing, so no import" },
  "connector.*.sync": { pass: "synced recently", warn: "no recent sync", fail: "last sync failed", not_applicable: "isn't syncing" },
  "connector.*.dead_letters": DEAD_LETTER_PHRASES,
  "connector.*.webhooks": { pass: "webhooks or pings are taken, each checked against its signature", warn: "a webhook setting is set but another it needs isn't", not_applicable: "webhooks aren't used; the scheduled sync reads every change" },
  "connector.*.webhooks#quiet": { warn: "webhooks are taken, but none has been accepted for days; the URL may not be registered with the vendor" },
  "connector.*.webhooks#rejected_unauthorized": { warn: "recent webhook deliveries were all turned away as unsigned or wrongly signed, which usually means a wrong signing secret" },
  "connector.*.webhooks#rejected_too_large": { warn: "recent webhook deliveries were all turned away as too large" },
  "connector.*.webhooks#rejected_rate_limited": { warn: "recent webhook deliveries were all turned away as over the per-minute limit" },
  "connector.*.webhooks#rejected_processing_failed": { warn: "recent webhook deliveries were signed correctly but all couldn't be used" },
  dead_letters: DEAD_LETTER_PHRASES,
  departments: { pass: "departments turned on have the data their rules need", fail: "no department turned on has the data its rules need" },
  "department.*": { pass: "has the data its rules need and the rules ran", warn: "lacks data, or the rules haven't run over it yet", fail: "has none of the data its rules need", not_applicable: "has no known data needs" },
  reasoning: { pass: "scheduled reasoning is running", warn: "reasoning is off, behind or has failed lately", fail: "the rules haven't finished a run, or keep failing", not_applicable: "scheduled reasoning isn't reported" },
  verify: { pass: "the last sync verification matched", warn: "sync verification hasn't run or couldn't check everything", fail: "the last sync verification found a mismatch", not_applicable: "sync verification doesn't apply" },
  thresholds: { pass: "threshold suggestions agree with the settings", warn: "threshold suggestions differ from the settings", not_applicable: "no threshold suggestions yet" },
  backups: {
    pass: "a recent backup that was read back is recorded, or the database host takes them",
    warn: "the last recorded backup is old or wasn't read back",
    fail: "no backup is recorded",
    not_applicable: "backup records aren't kept on this instance",
  },
  retention: { pass: "raw vendor data is cleared on schedule" },
  monitoring: { pass: "a support key is set", warn: "no support key is set" },
  reports: { pass: "every report set up has the data it needs", warn: "some reports are missing data they need", fail: "a report's own setting isn't in the expected form" },
  "report.*": { pass: "has the data it needs", warn: "is missing some of the data it needs", fail: "one of its own settings isn't in the expected form", not_applicable: "isn't set up or has nothing to count yet" },
};

const GENERIC_PHRASES: Record<ReadinessStatus, string> = { pass: "passes", warn: "needs a look", fail: "fails", not_applicable: "doesn't apply" };

/** A check's id as the support key sees it, and its kind: the subject, shown as a label, and the id with it as *. */
function supportCheckId(c: ReadinessCheck): { id: string; kind: string } {
  const parts = c.id.split(".");
  if (c.subject === null || parts[1] !== c.subject) return { id: supportLabel(c.id), kind: c.id };
  return { id: supportLabel([parts[0], supportLabel(c.subject), ...parts.slice(2)].join(".")), kind: [parts[0], "*", ...parts.slice(2)].join(".") };
}

/** Cuts a report down to what the support key may see. */
export function supportReadiness(report: ReadinessReport): SupportReadiness {
  return {
    generatedAt: report.generatedAt,
    verdict: report.verdict,
    summary: { ...report.summary },
    checks: report.checks.map((c) => {
      const { id, kind } = supportCheckId(c);
      const coded = c.code === undefined ? undefined : SUPPORT_READINESS_PHRASES[`${kind}#${c.code}`]?.[c.status];
      return { id, status: c.status, reason: coded ?? SUPPORT_READINESS_PHRASES[kind]?.[c.status] ?? GENERIC_PHRASES[c.status] };
    }),
  };
}
