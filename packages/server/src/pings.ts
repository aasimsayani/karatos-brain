import {
  affirmPing,
  authorizeNetPing,
  BIGCOMMERCE_REPLAY_GUARD_MS,
  bigCommercePing,
  CLOVER_REPLAY_GUARD_MS,
  cloverPing,
  dropboxPing,
  gustoPing,
  hubSpotPing,
  mailchimpPing,
  microsoftClientStateOk,
  microsoftOneDrivePing,
  mondayPing,
  quickBooksPing,
  xeroPing,
} from "@karatos/connectors";
import type { PingVerifier } from "@karatos/core";
import { missing, setting, type Env } from "./connector-factory.js";
import { FACTORIES } from "./connectors/index.js";
import type { WebhookReplayGuards } from "./webhook-replay.js";

/**
 * Pings: webhooks that only say "something changed", from vendors whose
 * deliveries carry no record. The webhook route checks each one with the
 * connector's own verifier (its `<vendor>Ping`), answers at once, and asks
 * the sync runner for an early incremental sync of that connector: the same
 * read-only sync the schedule runs, under the same lock. Pings close together
 * are coalesced and early syncs are capped per hour, so a burst of pings
 * makes at most one sync and a noisy vendor can't keep a connector syncing.
 * The early syncs' start times are kept in delivery health (onStarted) and
 * restored after a restart, so the hourly cap lasts across one.
 *
 * Nothing here calls a vendor: a verifier compares a signature or token from
 * the instance's own settings, and the sync runs after the answer is sent.
 */

/** How one notification-only integration's pings are checked. */
export interface PingAdapter {
  /** The settings only its pings need, by name; readiness and the docs list them. */
  settings: readonly string[];
  /** Every setting the pings and the sync they prompt can't work without that this instance hasn't set. */
  needs(env: Env): string[];
  /** `replay`, when given, makes the connector's replay guard (if it has one) last across a restart. */
  verifier(env: Env, replay?: WebhookReplayGuards): PingVerifier;
}

const unique = (names: readonly string[]) => [...new Set(names)];
const req = (env: Env, name: string) => setting(env, name)!;

/** An adapter whose sync is the connector's own factory and whose pings need `settings`. */
function ping(id: string, settings: readonly string[], verifier: (env: Env, replay?: WebhookReplayGuards) => PingVerifier, extra: (env: Env) => string[] = () => []): PingAdapter {
  const factory = FACTORIES[id]!;
  return { settings, needs: (env) => unique([...factory.needs(env), ...missing(env, settings), ...extra(env)]), verifier };
}

/**
 * The notification-only integrations whose pings the route takes, by catalog
 * id. Google Workspace and Plaid are left out on purpose; see docs/webhooks.md.
 */
export const PING_ADAPTERS: Readonly<Record<string, PingAdapter>> = {
  affirm: ping("affirm", ["AFFIRM_WEBHOOK_SECRET"], (env) => affirmPing({ signingSecret: req(env, "AFFIRM_WEBHOOK_SECRET") })),
  authorize_net: ping("authorize_net", ["AUTHORIZE_NET_SIGNATURE_KEY"], (env) => authorizeNetPing({ signatureKey: req(env, "AUTHORIZE_NET_SIGNATURE_KEY") })),
  bigcommerce: ping("bigcommerce", ["BIGCOMMERCE_WEBHOOK_SECRET"], (env, replay) =>
    bigCommercePing({
      secret: req(env, "BIGCOMMERCE_WEBHOOK_SECRET"),
      storeHash: req(env, "BIGCOMMERCE_STORE_HASH"),
      ...(replay ? { replayGuard: replay.guard("bigcommerce", BIGCOMMERCE_REPLAY_GUARD_MS) } : {}),
    }),
  ),
  clover: ping("clover", ["CLOVER_WEBHOOK_AUTH_CODE"], (env, replay) => {
    const appId = setting(env, "CLOVER_APP_ID");
    return cloverPing({
      authCode: req(env, "CLOVER_WEBHOOK_AUTH_CODE"),
      merchantId: req(env, "CLOVER_MERCHANT_ID"),
      ...(appId !== undefined ? { appId } : {}),
      ...(replay ? { replayGuard: replay.guard("clover", CLOVER_REPLAY_GUARD_MS) } : {}),
    });
  }),
  // Dropbox signs pings with the app secret the sync already needs.
  dropbox: ping("dropbox", ["DROPBOX_APP_SECRET"], (env) => dropboxPing({ appSecret: req(env, "DROPBOX_APP_SECRET") })),
  gusto: ping("gusto", ["GUSTO_WEBHOOK_VERIFICATION_TOKEN"], (env) => gustoPing({ verificationToken: req(env, "GUSTO_WEBHOOK_VERIFICATION_TOKEN"), companyUuid: req(env, "GUSTO_COMPANY_UUID") })),
  // HubSpot signs the URL it called, which only PUBLIC_BASE_URL gives.
  hubspot: ping("hubspot", ["HUBSPOT_WEBHOOK_SECRET"], (env) => hubSpotPing({ clientSecret: req(env, "HUBSPOT_WEBHOOK_SECRET") }), (env) => missing(env, ["PUBLIC_BASE_URL"])),
  mailchimp: ping("mailchimp", ["MAILCHIMP_WEBHOOK_SECRET"], (env) => {
    const signingSecret = setting(env, "MAILCHIMP_WEBHOOK_SIGNING_SECRET");
    return mailchimpPing({ secret: req(env, "MAILCHIMP_WEBHOOK_SECRET"), ...(signingSecret !== undefined ? { signingSecret } : {}) });
  }),
  microsoft_onedrive: ping("microsoft_onedrive", ["MICROSOFT_GRAPH_CLIENT_STATE"], (env) => {
    const clientState = req(env, "MICROSOFT_GRAPH_CLIENT_STATE");
    if (!microsoftClientStateOk(clientState)) throw new Error("MICROSOFT_GRAPH_CLIENT_STATE must be 16 to 128 printable characters");
    return microsoftOneDrivePing({ clientState });
  }),
  monday: ping("monday", ["MONDAY_WEBHOOK_SIGNING_SECRET"], (env) => mondayPing({ signingSecret: req(env, "MONDAY_WEBHOOK_SIGNING_SECRET") })),
  quickbooks: ping("quickbooks", ["QUICKBOOKS_WEBHOOK_VERIFIER_TOKEN"], (env) => quickBooksPing({ verifierToken: req(env, "QUICKBOOKS_WEBHOOK_VERIFIER_TOKEN"), realmId: req(env, "QUICKBOOKS_REALM_ID") })),
  xero: ping("xero", ["XERO_WEBHOOK_KEY"], (env) => xeroPing({ webhookKey: req(env, "XERO_WEBHOOK_KEY"), tenantId: req(env, "XERO_TENANT_ID") })),
};

/** Integration ids whose pings the route takes. */
export const PING_INTEGRATIONS = Object.keys(PING_ADAPTERS);

/** Notification-only integrations whose pings the route doesn't take, and why. Readiness and the docs say so. */
export const PINGS_NOT_TAKEN: Readonly<Record<string, string>> = {
  google_workspace: "Drive and Calendar pings come only on push channels, which opening is a write the instance keeps off, so there is no channel to check a ping against",
  plaid: "Plaid's check needs a key fetched from Plaid for each ping, and the route never calls a vendor",
};

/** Seconds a first ping waits for others to join it before its early sync starts. */
export const DEFAULT_PING_DEBOUNCE_SECONDS = 60;
/** Early syncs one connector may have each hour; pings past it wait for the schedule. */
export const DEFAULT_PING_MAX_SYNCS_PER_HOUR = 6;
const HOUR_MS = 3_600_000;

/** What became of one verified ping. */
export type PingOutcome =
  /** An early sync will start when the debounce window ends. */
  | "scheduled"
  /** Joined the early sync already waiting for this connector. */
  | "coalesced"
  /** This connector had its early syncs for the hour; the scheduled sync reads the change. */
  | "capped";

export interface PingSchedulerOptions {
  /** Starts one connector's early sync; the runner's syncEarly. Null when it can't (stopped, not scheduled). */
  syncEarly: (id: string) => Promise<unknown> | null;
  debounceMs: number;
  maxPerHour: number;
  now?: () => number;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  /** Receives each log line's fields: ids and outcomes only. */
  log?: (fields: Record<string, unknown>) => void;
  /**
   * Told each time an early sync starts, with the start times the hourly cap now counts, so delivery health can keep
   * them and restore() them after a restart. It must not wait; a throw is ignored.
   */
  onStarted?: (id: string, startTimes: number[]) => void;
}

/**
 * Coalesces pings into early syncs. The first ping for a connector starts a
 * window of `debounceMs`; pings inside it join it; when it ends one early
 * sync starts, unless the connector has had `maxPerHour` in the last hour.
 * ping() never waits and never throws.
 */
export function createPingScheduler(options: PingSchedulerOptions) {
  const now = options.now ?? (() => Date.now());
  const setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  const log = options.log ?? ((fields) => console.log(JSON.stringify({ msg: "ping", ...fields })));
  const waiting = new Map<string, unknown>();
  const started = new Map<string, number[]>();
  let stopped = false;

  /** Early syncs started for `id` within the last hour, forgetting older ones. */
  function recent(id: string, at: number): number[] {
    const kept = (started.get(id) ?? []).filter((t) => at - t < HOUR_MS);
    started.set(id, kept);
    return kept;
  }

  function fire(id: string): void {
    waiting.delete(id);
    if (stopped) return;
    // ping() checked the cap when it opened this window, and only one window per connector is open at a time.
    const at = now();
    const times = recent(id, at);
    let run: Promise<unknown> | null;
    try {
      run = options.syncEarly(id);
    } catch (error) {
      log({ integration: id, outcome: "sync_failed", error: error instanceof Error ? error.name : "unknown" });
      return;
    }
    if (run === null) {
      log({ integration: id, outcome: "not_scheduled" });
      return;
    }
    times.push(at);
    try {
      options.onStarted?.(id, [...times]);
    } catch {
      // Delivery health is best-effort; the sync has started either way.
    }
    log({ integration: id, outcome: "sync_started" });
    run.catch((error: unknown) => log({ integration: id, outcome: "sync_failed", error: error instanceof Error ? error.name : "unknown" }));
  }

  return {
    ping(id: string): PingOutcome {
      if (waiting.has(id)) return "coalesced";
      if (stopped || recent(id, now()).length >= options.maxPerHour) return "capped";
      waiting.set(
        id,
        setTimer(() => fire(id), options.debounceMs),
      );
      return "scheduled";
    },
    /**
     * Adds early-sync start times kept before a restart, so the hourly cap counts them. The debounce window isn't
     * restored: the sync runner starts a full round as soon as the instance starts, which reads whatever an early sync
     * that was waiting would have.
     */
    restore(id: string, startTimes: readonly number[]): void {
      const at = now();
      // NaN and times still to come are left out; recent() drops those more than an hour old.
      const merged = new Set([...(started.get(id) ?? []), ...startTimes.filter((t) => t <= at)]);
      started.set(id, [...merged].sort((a, b) => a - b));
    },
    /** Early syncs started for `id` in the last hour. */
    startedLastHour: (id: string) => recent(id, now()).length,
    /** Drops every waiting early sync; later pings are capped. */
    stop(): void {
      stopped = true;
      for (const timer of waiting.values()) clearTimer(timer);
      waiting.clear();
    },
  };
}

export type PingScheduler = ReturnType<typeof createPingScheduler>;
