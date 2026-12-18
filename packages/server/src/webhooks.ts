import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { parseJsonWithoutNul } from "./http.js";
import {
  ATTENTIVE_WEBHOOK_MAX_BYTES,
  checkCustomerRefKey,
  docusignSignatures,
  formWebhookEvents,
  resolveFormProfile,
  slackUrlVerification,
  SQUARE_REPLAY_WINDOW_MS,
  SquareReplayGuard,
  squareNotification,
  verifyDocusignConnect,
  verifyFormWebhook,
  verifyKlaviyoWebhook,
  verifyShopifyWebhook,
  verifySlackWebhook,
  verifySquareWebhook,
  verifyStripeWebhook,
  verifyTypeformWebhook,
  verifyWixWebhook,
  verifyWooCommerceWebhook,
  WIX_MAX_WEBHOOK_BYTES,
  WIX_REPLAY_WINDOW_MS,
  wixWebhookKey,
  WixReplayGuard,
  WOOCOMMERCE_REPLAY_WINDOW_MS,
  wooCommerceDeliveryId,
  WooCommerceReplayGuard,
  type AttentiveConnector,
  type MetaConnector,
} from "@karatos/connectors";
import { DeadLetteredError, type BrainPipeline, type Connector, type MemoryStore, type PingAnswer } from "@karatos/core";
import { missing, setting, type ConnectorStore, type Env } from "./connector-factory.js";
import { FACTORIES } from "./connectors/index.js";
import { PING_ADAPTERS, type PingOutcome } from "./pings.js";
import type { WebhookHealth, WebhookHealthOutcome } from "./webhook-health.js";
import type { WebhookReplayGuards } from "./webhook-replay.js";

/**
 * The instance's inbound webhook route: POST /v1/webhooks/<integration id>.
 *
 * Vendors push changes here. A delivery is taken only for an integration
 * that is turned on (ENABLED_INTEGRATIONS) and has every setting its webhook
 * needs; anything else is answered 404, exactly like a path that doesn't
 * exist. The raw body is read with a size cap before anything parses it and
 * goes, byte for byte, to the connector's own signature check. A failed check
 * is answered 401 with a generic body that never says why. A verified
 * delivery becomes events through the connector's own code and goes into the
 * same pipeline a scheduled sync feeds, so its idempotency keys make a
 * redelivery, or a record the sync already read, a duplicate.
 *
 * A failure after the signature checked out (a body that doesn't parse, a
 * connector or store error) is dead-lettered with the body's size and hash,
 * never the body, and answered 200, so the vendor doesn't retry it for days;
 * the scheduled sync reads the same records. Only when even the dead letter
 * can't be written is the answer 500, so the vendor tries again later.
 *
 * Vendors whose webhooks only say "something changed" (pings) are taken at
 * the same route: the connector's own check verifies the ping, the answer is
 * sent at once, and the sync runner is asked for an early incremental sync of
 * that connector, coalesced and capped (see pings.ts). Nothing from a ping's
 * body is stored.
 *
 * Replay guards (Square, Wix, WooCommerce, and the BigCommerce and Clover
 * pings) take each delivery id once while the vendor could still send it.
 * Given a lasting store (see webhook-replay.ts), what they take is kept as a
 * keyed digest and read back before the first delivery after a restart, so a
 * replay is answered and counted the same either side of one.
 *
 * Each answer is counted in the instance's delivery health (see
 * webhook-health.ts): when a delivery was last accepted, when one was last
 * turned away and the category why, and counts by the hour. It is written
 * after the answer, and a failed write never changes the answer. The rate
 * window is kept there too, so the per-minute limit lasts across a restart.
 *
 * The route only receives: it never calls a vendor and performs no write.
 * Handshakes (Meta's verification GET, Slack's url_verification) are
 * answered only by the connector's own code. Logs carry the integration id,
 * the outcome and counts: never a header, a body, a secret or a signature.
 */

export const WEBHOOK_PATH_PREFIX = "/v1/webhooks/";
/** The largest body read for a ping: 256 KiB. A ping names changes; it carries no records. */
export const PING_MAX_BODY_BYTES = 262_144;
/** The largest body read for an integration that doesn't declare its own cap: 1 MiB. */
export const WEBHOOK_MAX_BODY_BYTES = 1_048_576;
/** Deliveries one integration may make each minute before the route answers 429. Vendors retry those. */
export const DEFAULT_WEBHOOK_RATE_LIMIT = 600;
export const WEBHOOK_RATE_WINDOW_MS = 60_000;
/** The longest integration id the route reads from a path. */
const MAX_ID_LENGTH = 40;

/** One delivery as a receiver sees it. */
export interface WebhookDelivery {
  /** The body exactly as received, never parsed or re-encoded. */
  raw: Buffer;
  /** A request header by lowercase name, or undefined when it is absent or repeated. */
  header(name: string): string | undefined;
  /** The full public URL the vendor sent to: PUBLIC_BASE_URL followed by the request's path and query. Undefined without PUBLIC_BASE_URL. */
  publicUrl: string | undefined;
  /** The request's query string, decoded. */
  query: URLSearchParams;
  method: string;
  now: Date;
}

/** An answer written by a connector's own handshake code: text is sent as text/plain, json as application/json. */
export type WebhookAnswer = PingAnswer;

export type WebhookCheck =
  /** The signature (or token) didn't check out. Answered 401, without saying why. */
  | { ok: false }
  /** A verified handshake, answered as the connector says. */
  | { ok: true; answer: WebhookAnswer }
  /** A verified delivery the connector's replay guard has already seen. Answered 200; nothing is processed. */
  | { ok: true; replay: true }
  /**
   * A verified ping. When `ping` is true, an early sync of the integration is asked for; nothing from the body is kept.
   * `replay` is true when the connector's replay guard had already taken it.
   */
  | { ok: true; ping: boolean; replay?: boolean }
  /** A verified delivery. `events` parses it and runs the connector's own code; a throw is dead-lettered. */
  | { ok: true; events: () => unknown[] };

/** Receives one integration's deliveries, with the state its connector keeps between them. */
export interface WebhookReceiver {
  /** The source events are stored under, the connector's own. */
  source: string;
  /** The largest body read, in bytes. */
  maxBytes: number;
  /** Answers a GET handshake. Absent: a GET is answered 405. */
  challenge?(query: URLSearchParams): WebhookAnswer;
  receive(delivery: WebhookDelivery): WebhookCheck;
}

/** How one integration's receiver is made from the instance's settings. */
export interface WebhookAdapter {
  /** Every setting the receiver can't work without that this instance hasn't set, by name. */
  needs(env: Env): string[];
  /** `replay`, when given, makes the receiver's replay guards last across a restart; without it they are in memory. */
  make(env: Env, store?: ConnectorStore, replay?: WebhookReplayGuards): Promise<WebhookReceiver>;
}

/** A guard's first-delivery check: the lasting one when given, else the connector's own in memory. */
function firstDeliveryOf(replay: WebhookReplayGuards | undefined, integration: string, windowMs: number, inMemory: { firstDelivery(id: string): boolean }) {
  if (!replay) return (id: string, _at: Date) => inMemory.firstDelivery(id);
  const guard = replay.guard(integration, windowMs);
  return (id: string, at: Date) => guard.firstDelivery(id, at.getTime());
}

const parse = (raw: Buffer): unknown => parseJsonWithoutNul(raw.toString("utf8"));
/** The body as JSON, or as text when it isn't JSON (WooCommerce's ping is form-encoded). */
const parseOrText = (raw: Buffer): unknown => {
  const text = raw.toString("utf8");
  try {
    return parseJsonWithoutNul(text);
  } catch {
    return text.replaceAll("\0", "");
  }
};
const unique = (names: readonly string[]) => [...new Set(names)];

/**
 * An adapter for a connector the scheduled sync also builds: it needs the
 * connector's own settings plus the webhook's signing settings, and makes
 * the connector once with the same factory the sync uses.
 */
function withConnector<C extends Connector = Connector>(
  id: string,
  signing: readonly string[],
  build: (env: Env, connector: C, replay: WebhookReplayGuards | undefined) => Omit<WebhookReceiver, "source">,
): WebhookAdapter {
  const factory = FACTORIES[id]!;
  return {
    needs: (env) => unique([...factory.needs(env), ...missing(env, signing)]),
    make: async (env, store, replay) => {
      const connector = (await factory.make(env, store)) as C;
      return { source: connector.source, ...build(env, connector, replay) };
    },
  };
}

const events = (connector: Connector, delivery: () => unknown) => () => connector.handleWebhook!(delivery());

/**
 * The integrations whose deliveries the route takes, by catalog id. Each
 * adapts the request to the connector's own verifier, handshake and
 * handleWebhook; none changes what the connector does.
 */
export const WEBHOOK_ADAPTERS: Readonly<Record<string, WebhookAdapter>> = {
  attentive: withConnector<AttentiveConnector>("attentive", [], (_env, c) => ({
    maxBytes: ATTENTIVE_WEBHOOK_MAX_BYTES,
    receive: (d) => (c.verifyWebhook(d.raw, d.header("x-attentive-hmac-sha256")).ok ? { ok: true, events: events(c, () => parse(d.raw)) } : { ok: false }),
  })),

  custom_forms: {
    // Signed website forms need only the instance's signing secret; Typeform deliveries also need the connector that reads Typeform.
    needs: (env) => missing(env, ["WEBHOOK_SIGNING_SECRET", "CUSTOMER_REF_KEY"]),
    make: async (env, store) => {
      const secret = setting(env, "WEBHOOK_SIGNING_SECRET")!;
      const customerKey = checkCustomerRefKey(setting(env, "CUSTOMER_REF_KEY"));
      const profile = await resolveFormProfile(env.FORMS_MAPPING_PROFILE);
      const typeformSecret = setting(env, "TYPEFORM_WEBHOOK_SECRET");
      const factory = FACTORIES.custom_forms!;
      const typeform = typeformSecret && factory.needs(env).length === 0 ? await factory.make(env, store) : null;
      return {
        source: "custom_forms",
        maxBytes: WEBHOOK_MAX_BODY_BYTES,
        receive: (d) => {
          const typeformSignature = d.header("typeform-signature");
          if (typeformSignature !== undefined) {
            return typeform && verifyTypeformWebhook(typeformSecret!, d.raw, typeformSignature).ok ? { ok: true, events: events(typeform, () => parse(d.raw)) } : { ok: false };
          }
          const check = verifyFormWebhook(secret, d.raw, { timestamp: d.header("x-karatos-timestamp"), signature: d.header("x-karatos-signature") }, d.now.getTime() / 1000);
          return check.ok ? { ok: true, events: () => formWebhookEvents(parse(d.raw), { profile, customerKey, receivedAt: d.now.toISOString() }) } : { ok: false };
        },
      };
    },
  },

  docusign: withConnector("docusign", ["DOCUSIGN_CONNECT_HMAC_KEYS"], (env, c) => {
    const keys = setting(env, "DOCUSIGN_CONNECT_HMAC_KEYS")!.split(",");
    return {
      maxBytes: WEBHOOK_MAX_BODY_BYTES,
      receive: (d) => (verifyDocusignConnect(keys, d.raw, docusignSignatures(d.header)).ok ? { ok: true, events: events(c, () => parse(d.raw)) } : { ok: false }),
    };
  }),

  klaviyo: withConnector("klaviyo", ["KLAVIYO_WEBHOOK_SECRET"], (env, c) => {
    const secret = setting(env, "KLAVIYO_WEBHOOK_SECRET")!;
    return {
      maxBytes: WEBHOOK_MAX_BODY_BYTES,
      receive: (d) => {
        const headers = { signature: d.header("klaviyo-signature"), timestamp: d.header("klaviyo-timestamp"), webhookId: d.header("klaviyo-webhook-id") };
        return verifyKlaviyoWebhook(secret, d.raw, headers, d.now.getTime()).ok ? { ok: true, events: events(c, () => parse(d.raw)) } : { ok: false };
      },
    };
  }),

  meta: withConnector<MetaConnector>("meta", [], (_env, c) => ({
    maxBytes: WEBHOOK_MAX_BODY_BYTES,
    // Meta's verification GET: the connector compares the verify token and gives the challenge, or turns it down.
    challenge: (query) => {
      const challenge = c.webhookChallenge(query);
      return challenge === null ? { status: 403, text: "forbidden" } : { status: 200, text: challenge };
    },
    receive: (d) => (c.verifyWebhook(d.raw, d.header("x-hub-signature-256")).ok ? { ok: true, events: events(c, () => parse(d.raw)) } : { ok: false }),
  })),

  shopify: withConnector("shopify", ["SHOPIFY_WEBHOOK_SECRET"], (env, c) => {
    const secret = setting(env, "SHOPIFY_WEBHOOK_SECRET")!;
    return {
      maxBytes: WEBHOOK_MAX_BODY_BYTES,
      receive: (d) =>
        verifyShopifyWebhook(secret, d.raw, d.header("x-shopify-hmac-sha256")) ? { ok: true, events: events(c, () => ({ topic: d.header("x-shopify-topic") ?? "", payload: parse(d.raw) })) } : { ok: false },
    };
  }),

  slack: withConnector("slack", ["SLACK_SIGNING_SECRET"], (env, c) => {
    const secret = setting(env, "SLACK_SIGNING_SECRET")!;
    return {
      maxBytes: WEBHOOK_MAX_BODY_BYTES,
      receive: (d) => {
        const check = verifySlackWebhook(secret, { body: d.raw, signature: d.header("x-slack-signature"), timestamp: d.header("x-slack-request-timestamp") }, d.now.getTime());
        if (!check.ok) return { ok: false };
        // Slack's url_verification, sent when the request URL is saved, is answered with its challenge by the connector's own check.
        let challenge: string | null = null;
        try {
          challenge = slackUrlVerification(parse(d.raw));
        } catch {
          challenge = null;
        }
        return challenge !== null ? { ok: true, answer: { status: 200, text: challenge } } : { ok: true, events: events(c, () => parse(d.raw)) };
      },
    };
  }),

  square: {
    needs: (env) => unique([...FACTORIES.square!.needs(env), ...missing(env, ["SQUARE_WEBHOOK_SIGNATURE_KEY"]), ...(setting(env, "SQUARE_WEBHOOK_URL") || setting(env, "PUBLIC_BASE_URL") ? [] : ["PUBLIC_BASE_URL"])]),
    make: async (env, store, replay) => {
      const c = await FACTORIES.square!.make(env, store);
      const key = setting(env, "SQUARE_WEBHOOK_SIGNATURE_KEY")!;
      // Square signs the notification URL with the body: the subscription's URL exactly as set, or this instance's public one.
      const fixedUrl = setting(env, "SQUARE_WEBHOOK_URL");
      const first = firstDeliveryOf(replay, "square", SQUARE_REPLAY_WINDOW_MS, new SquareReplayGuard());
      return {
        source: c.source,
        maxBytes: WEBHOOK_MAX_BODY_BYTES,
        receive: (d) => {
          if (!verifySquareWebhook(key, fixedUrl ?? d.publicUrl ?? "", d.raw, d.header("x-square-hmacsha256-signature")).ok) return { ok: false };
          let eventId: string | undefined;
          try {
            eventId = squareNotification(parse(d.raw))?.eventId;
          } catch {
            eventId = undefined;
          }
          if (eventId !== undefined && !first(eventId, d.now)) return { ok: true, replay: true };
          return { ok: true, events: events(c, () => parse(d.raw)) };
        },
      };
    },
  },

  stripe: withConnector("stripe", ["STRIPE_WEBHOOK_SECRET"], (env, c) => {
    const secret = setting(env, "STRIPE_WEBHOOK_SECRET")!;
    return {
      maxBytes: WEBHOOK_MAX_BODY_BYTES,
      receive: (d) => (verifyStripeWebhook(secret, d.raw, d.header("stripe-signature"), Math.floor(d.now.getTime() / 1000)).ok ? { ok: true, events: events(c, () => parse(d.raw)) } : { ok: false }),
    };
  }),

  wix: withConnector("wix", ["WIX_WEBHOOK_PUBLIC_KEY"], (env, c, replay) => {
    const key = wixWebhookKey(setting(env, "WIX_WEBHOOK_PUBLIC_KEY"));
    if (!key) throw new Error("WIX_WEBHOOK_PUBLIC_KEY isn't an RSA public key");
    const instanceId = setting(env, "WIX_INSTANCE_ID")!;
    const first = firstDeliveryOf(replay, "wix", WIX_REPLAY_WINDOW_MS, new WixReplayGuard());
    return {
      maxBytes: WIX_MAX_WEBHOOK_BYTES,
      receive: (d) => {
        const check = verifyWixWebhook(key, d.raw, { instanceId, now: d.now });
        if (!check.ok) return { ok: false };
        // The id is checked by verifyWixWebhook; Wix's event ids are GUIDs, the same in either case.
        if (!first(check.delivery.eventId.toLowerCase(), d.now)) return { ok: true, replay: true };
        return { ok: true, events: events(c, () => check.delivery) };
      },
    };
  }),

  woocommerce: withConnector("woocommerce", ["WOOCOMMERCE_WEBHOOK_SECRET"], (env, c, replay) => {
    const secret = setting(env, "WOOCOMMERCE_WEBHOOK_SECRET")!;
    const first = firstDeliveryOf(replay, "woocommerce", WOOCOMMERCE_REPLAY_WINDOW_MS, new WooCommerceReplayGuard());
    return {
      maxBytes: WEBHOOK_MAX_BODY_BYTES,
      receive: (d) => {
        if (!verifyWooCommerceWebhook(secret, d.raw, d.header("x-wc-webhook-signature")).ok) return { ok: false };
        // Each delivery id is taken once; a delivery without a readable one is treated as already seen.
        const deliveryId = wooCommerceDeliveryId(d.header("x-wc-webhook-delivery-id"));
        if (deliveryId === undefined || !first(deliveryId, d.now)) return { ok: true, replay: true };
        return { ok: true, events: events(c, () => ({ topic: d.header("x-wc-webhook-topic") ?? "", payload: parseOrText(d.raw) })) };
      },
    };
  }),
};

/** Integration ids the route can take deliveries for. */
export const WEBHOOK_INTEGRATIONS = Object.keys(WEBHOOK_ADAPTERS);

/** A ping adapter as the route sees it: a receiver that checks pings and keeps no connector. */
function pingWebhookAdapter(id: string): WebhookAdapter {
  const adapter = PING_ADAPTERS[id]!;
  return {
    needs: (env) => adapter.needs(env),
    make: async (env, _store, replay) => {
      const verifier = adapter.verifier(env, replay);
      return {
        source: id,
        maxBytes: PING_MAX_BODY_BYTES,
        ...(verifier.pingChallenge ? { challenge: (query: URLSearchParams) => verifier.pingChallenge!(query) } : {}),
        receive: (d) => {
          const check = verifier.verifyPing({ method: d.method, raw: d.raw, header: d.header, query: d.query, publicUrl: d.publicUrl, now: d.now });
          if (!check.ok) return { ok: false };
          if ("answer" in check) return { ok: true, answer: check.answer };
          return check.replay === true ? { ok: true, ping: false, replay: true } : { ok: true, ping: check.sync };
        },
      };
    },
  };
}

/** The adapter for an integration id, data webhooks first, then pings. */
function adapterFor(id: string): WebhookAdapter | undefined {
  if (Object.hasOwn(WEBHOOK_ADAPTERS, id)) return WEBHOOK_ADAPTERS[id]!;
  if (Object.hasOwn(PING_ADAPTERS, id)) return pingWebhookAdapter(id);
  return undefined;
}

export interface SkippedWebhook {
  id: string;
  /** The settings it still needs, by name. */
  missing: string[];
}

/** The receivers an instance runs: one for each turned-on integration that has every setting its webhook needs. */
export interface InstanceWebhooks {
  receivers: Readonly<Record<string, () => Promise<WebhookReceiver>>>;
  /** Turned-on integrations that could take webhooks but lack a setting, named, never with values. */
  skipped: SkippedWebhook[];
  /** Which of the receivers take pings, which prompt an early sync, rather than data. */
  pings: string[];
}

/** Lasting replay guards as the route uses them: the guards, and a read of what they kept before a restart. */
export interface InstanceWebhookReplay extends WebhookReplayGuards {
  /** Reads back what was kept, once; never rejects. Awaited before each receiver is handed a delivery. */
  ready(): Promise<void>;
}

/**
 * Works out, once at startup, which integrations' deliveries the route
 * takes. Each receiver is made the first time a delivery arrives and kept,
 * so its replay guard lasts; a receiver that fails to build is tried again on
 * the next delivery. With `replay`, the guards last across a restart too:
 * what they kept is read back before a receiver is handed a delivery.
 */
export function instanceWebhooks(enabled: readonly string[], env: Env, store?: ConnectorStore, replay?: InstanceWebhookReplay): InstanceWebhooks {
  const receivers: Record<string, () => Promise<WebhookReceiver>> = {};
  const skipped: SkippedWebhook[] = [];
  const pings: string[] = [];
  for (const id of new Set(enabled)) {
    const adapter = adapterFor(id);
    if (!adapter) continue;
    const needs = adapter.needs(env);
    if (needs.length) {
      skipped.push({ id, missing: needs });
      continue;
    }
    if (Object.hasOwn(PING_ADAPTERS, id)) pings.push(id);
    let made: Promise<WebhookReceiver> | null = null;
    const receiver = () => {
      made ??= adapter.make(env, store, replay).catch((error: unknown) => {
        made = null;
        throw error;
      });
      return made;
    };
    receivers[id] = replay ? () => replay.ready().then(receiver) : receiver;
  }
  return { receivers, skipped, pings };
}

/** PUBLIC_BASE_URL as a base to put a path after: https, no query or fragment, no trailing slash. Throws on anything else. */
export function parsePublicBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error("PUBLIC_BASE_URL must be an https address, such as https://brain.example.test");
  }
  if (url.protocol !== "https:") throw new Error("PUBLIC_BASE_URL must start with https://");
  if (url.username || url.password || url.search || url.hash || raw.includes("?") || raw.includes("#")) throw new Error("PUBLIC_BASE_URL must have no user, query or fragment");
  let base = url.toString();
  while (base.endsWith("/")) base = base.slice(0, -1);
  return base;
}

/** The URL a vendor is told to send an integration's deliveries to. */
export const webhookUrl = (publicBaseUrl: string, id: string) => `${publicBaseUrl}${WEBHOOK_PATH_PREFIX}${id}`;

/** What the app is given to run the route; it adds its own pipeline, store and organization. */
export interface BrainWebhookSettings {
  receivers: Readonly<Record<string, () => Promise<WebhookReceiver>>>;
  /** PUBLIC_BASE_URL, parsed: where vendors reach the instance. The Host and X-Forwarded headers are never trusted for it. */
  publicBaseUrl?: string;
  /** Deliveries each integration may make each minute. Default DEFAULT_WEBHOOK_RATE_LIMIT. */
  rateLimitPerMinute?: number;
  now?: () => Date;
  /** Receives each log line's fields. Defaults to console.log as JSON. */
  log?: (fields: Record<string, unknown>) => void;
  /**
   * Told of each verified ping that names a change, by integration id; the ping scheduler's ping(). It must not
   * wait: the sync it asks for runs after the answer is sent. Without it a ping is answered and nothing runs.
   */
  onPing?: (id: string) => PingOutcome;
  /**
   * Delivery health: each answer is counted there, and the rate windows are kept and restored from it. Absent: nothing
   * is recorded and the rate limit starts afresh on each restart.
   */
  health?: WebhookHealth;
}

export interface BrainWebhookOptions extends BrainWebhookSettings {
  pipeline: BrainPipeline;
  memory: Pick<MemoryStore, "appendDeadLetter">;
  organizationId: string;
}

/** Whether a path segment is an integration id: lowercase letters, digits and underscores. Checked char by char. */
function integrationId(segment: string): string | null {
  if (segment.length === 0 || segment.length > MAX_ID_LENGTH) return null;
  for (const ch of segment) {
    const ok = (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || ch === "_";
    if (!ok) return null;
  }
  return segment;
}

/**
 * A request header's single value. A repeated header counts as absent, so a
 * second signature can't be slipped in: Node would join the two with a comma,
 * and a lenient decoder could read the first alone.
 */
function headerOf(req: IncomingMessage) {
  return (name: string): string | undefined => {
    const values = req.headersDistinct[name];
    return values?.length === 1 ? values[0] : undefined;
  };
}

class TooLarge extends Error {}

/** The raw body, up to `limit` bytes, as one buffer. Stops reading past the limit. */
async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > limit) throw new TooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new TooLarge();
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks, size);
}

type Reply = { status: number; json?: unknown; text?: string; headers?: Record<string, string> };

const answerReply = (answer: WebhookAnswer): Reply => (answer.text !== undefined ? { status: answer.status, text: answer.text } : { status: answer.status, json: answer.json });

const NOT_FOUND: Reply = { status: 404, json: { error: "not found" } };

/**
 * The handler for /v1/webhooks/<id>. Answers through `send`, which the app
 * gives so every answer carries its security headers.
 */
export function webhookHandler(options: BrainWebhookOptions) {
  const now = options.now ?? (() => new Date());
  const log = options.log ?? ((fields) => console.log(JSON.stringify({ msg: "webhook", ...fields })));
  const limit = options.rateLimitPerMinute ?? DEFAULT_WEBHOOK_RATE_LIMIT;
  const windows = new Map<string, { start: number; count: number }>();
  const health = options.health;
  // The rate windows recorded before a restart, read once, on the first delivery, and never in the way of one later.
  let restored: Promise<void> | null = null;
  const restoreRates = (h: WebhookHealth) =>
    (restored ??= h.load().then((records) => {
      for (const r of records) if (r.rateWindow) windows.set(r.integration, { start: Date.parse(r.rateWindow.start), count: r.rateWindow.count });
    }));

  function withinRate(id: string, at: number): boolean {
    let w = windows.get(id);
    if (!w || at - w.start >= WEBHOOK_RATE_WINDOW_MS || at < w.start) {
      w = { start: at, count: 0 };
      windows.set(id, w);
    }
    w.count++;
    health?.rate(id, w);
    return w.count <= limit;
  }

  /** Counts an answer in delivery health. Never throws, never waits. */
  const note = (id: string, outcome: WebhookHealthOutcome, at: Date) => health?.record(id, outcome, at);

  async function handle(req: IncomingMessage, path: string, query: URLSearchParams): Promise<Reply> {
    const id = integrationId(path.slice(WEBHOOK_PATH_PREFIX.length));
    const make = id !== null && Object.hasOwn(options.receivers, id) ? options.receivers[id] : undefined;
    // Unknown, turned off or not set up: the same answer as a path that doesn't exist, and nothing is read.
    if (!id || !make) return NOT_FOUND;
    const at = now();
    if (req.method !== "POST" && req.method !== "GET") {
      log({ integration: id, outcome: "method_not_allowed", status: 405 });
      return { status: 405, json: { error: "method not allowed" } };
    }
    if (health) await restoreRates(health);
    if (!withinRate(id, at.getTime())) {
      note(id, "rate_limited", at);
      log({ integration: id, outcome: "rate_limited", status: 429 });
      return { status: 429, json: { error: "too many requests" }, headers: { "retry-after": "60" } };
    }
    let receiver: WebhookReceiver;
    try {
      receiver = await make();
    } catch (error) {
      note(id, "processing_failed", at);
      log({ integration: id, outcome: "unavailable", status: 503, error: error instanceof Error ? error.name : "unknown" });
      return { status: 503, json: { error: "unavailable" } };
    }
    if (req.method === "GET") {
      if (!receiver.challenge) {
        log({ integration: id, outcome: "method_not_allowed", status: 405 });
        return { status: 405, json: { error: "method not allowed" } };
      }
      const answer = receiver.challenge(query);
      log({ integration: id, outcome: answer.status === 200 ? "handshake" : "handshake_rejected", status: answer.status });
      return answerReply(answer);
    }

    let raw: Buffer;
    try {
      raw = await readBody(req, receiver.maxBytes);
    } catch (error) {
      if (!(error instanceof TooLarge)) throw error;
      note(id, "too_large", at);
      log({ integration: id, outcome: "too_large", status: 413 });
      return { status: 413, json: { error: "request body too large" }, headers: { connection: "close" } };
    }
    const delivery: WebhookDelivery = {
      raw,
      header: headerOf(req),
      publicUrl: options.publicBaseUrl === undefined ? undefined : `${options.publicBaseUrl}${req.url ?? path}`,
      query,
      method: req.method,
      now: at,
    };
    let check: WebhookCheck;
    try {
      check = receiver.receive(delivery);
    } catch {
      check = { ok: false };
    }
    if (!check.ok) {
      note(id, "unauthorized", at);
      log({ integration: id, outcome: "rejected", status: 401 });
      return { status: 401, json: { error: "unauthorized" } };
    }
    if ("answer" in check) {
      note(id, check.answer.status === 200 ? "accepted" : "unauthorized", at);
      log({ integration: id, outcome: check.answer.status === 200 ? "handshake" : "handshake_rejected", status: check.answer.status });
      return answerReply(check.answer);
    }
    if ("ping" in check) {
      // Answered now; the early sync, if any, starts after the debounce window, never on this request.
      let outcome: PingOutcome | "ignored" | "failed" = "ignored";
      if (check.ping && options.onPing) {
        try {
          outcome = options.onPing(id);
        } catch {
          outcome = "failed";
        }
      }
      note(id, check.replay === true ? "ping_replay" : "ping", at);
      log({ integration: id, outcome: check.replay === true ? "ping_replay" : `ping_${outcome}`, status: 200 });
      return { status: 200, json: { received: true } };
    }
    if ("replay" in check) {
      note(id, "replay", at);
      log({ integration: id, outcome: "replay", status: 200, events: 0 });
      return { status: 200, json: { received: true } };
    }
    return ingest(id, receiver.source, raw, check.events, at);
  }

  /** Stores a verified delivery's events the way a scheduled sync does; anything that fails is dead-lettered, not retried. */
  async function ingest(id: string, source: string, raw: Buffer, make: () => unknown[], at: Date): Promise<Reply> {
    const counts = { events: 0, ingested: 0, duplicates: 0, deadLettered: 0 };
    try {
      const made = make();
      counts.events = made.length;
      for (const item of made) {
        const event = typeof item === "object" && item !== null ? { ...(item as object), organizationId: options.organizationId, source } : item;
        try {
          const result = await options.pipeline.ingest(event);
          if (result.duplicate) counts.duplicates++;
          else counts.ingested++;
        } catch (error) {
          if (!(error instanceof DeadLetteredError)) throw error;
          counts.deadLettered++;
        }
      }
    } catch (error) {
      const name = error instanceof Error ? error.name : "UnknownError";
      try {
        await options.memory.appendDeadLetter({
          id: `dl_webhook_${randomUUID()}`,
          organizationId: options.organizationId,
          source,
          reason: "webhook_processing_failed",
          issues: [{ path: "webhook", message: `${name} while processing a verified ${id} delivery` }],
          // The body may hold what the connector would never keep, so only its size and hash are kept.
          raw: { integration: id, bytes: raw.length, sha256: createHash("sha256").update(raw).digest("hex") },
          receivedAt: at.toISOString(),
        });
      } catch (stored) {
        note(id, "processing_failed", at);
        log({ integration: id, outcome: "failed", status: 500, error: name, deadLetter: stored instanceof Error ? stored.name : "unknown" });
        return { status: 500, json: { error: "internal error" } };
      }
      note(id, "processing_failed", at);
      log({ integration: id, outcome: "dead_lettered", status: 200, ...counts, error: name });
      return { status: 200, json: { received: true } };
    }
    note(id, "accepted", at);
    log({ integration: id, outcome: "accepted", status: 200, ...counts });
    return { status: 200, json: { received: true } };
  }

  return async (req: IncomingMessage, path: string, query: URLSearchParams): Promise<Reply> => {
    try {
      return await handle(req, path, query);
    } catch (error) {
      log({ outcome: "error", status: 500, error: error instanceof Error ? error.name : "unknown" });
      return { status: 500, json: { error: "internal error" } };
    }
  };
}

/** Writes a webhook reply with the given security headers. */
export function sendWebhookReply(res: ServerResponse, reply: Reply, securityHeaders: Record<string, string>): void {
  const body = reply.text !== undefined ? reply.text : JSON.stringify(reply.json ?? {});
  const type = reply.text !== undefined ? "text/plain; charset=utf-8" : "application/json";
  res.writeHead(reply.status, { ...securityHeaders, ...(reply.headers ?? {}), "content-type": type, "content-length": Buffer.byteLength(body) });
  res.end(body);
}

/** Readiness's view of the route: which turned-on integrations it takes deliveries for, and what the rest still need. */
export interface WebhookRouteStatus {
  receiving: string[];
  skipped: SkippedWebhook[];
  /** Integrations, receiving or skipped, whose webhooks are pings that prompt an early sync. */
  pings?: string[];
}

export const webhookRouteStatus = (webhooks: InstanceWebhooks): WebhookRouteStatus => ({
  receiving: Object.keys(webhooks.receivers),
  skipped: webhooks.skipped,
  pings: [...webhooks.pings, ...webhooks.skipped.filter((s) => Object.hasOwn(PING_ADAPTERS, s.id)).map((s) => s.id)],
});
