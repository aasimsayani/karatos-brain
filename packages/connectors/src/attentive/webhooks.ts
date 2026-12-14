import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Attentive webhooks. Attentive's read APIs need write-capable scopes (even
 * reading custom attributes asks for `attributes:write`), so the connector
 * asks for no API access at all and only receives what Attentive sends.
 *
 * Every delivery is a JSON POST carrying `x-attentive-hmac-sha256`, the hex
 * HMAC-SHA256 of the raw body keyed with the custom app's webhook signing
 * key. The signature is checked in constant time before the body is
 * parsed. Attentive signs no timestamp header, but each body has a signed
 * `timestamp` (Unix milliseconds); Attentive retries a failed delivery for
 * up to three days, so a body stamped more than three days (and an hour of
 * slack) ago, or more than five minutes ahead, is turned down as stale and a
 * captured delivery can't be replayed later.
 *
 * Deliveries carry no event id. Each event is keyed by its type, subscriber,
 * message and time, so a retry, or a replay inside the window, is a
 * duplicate (AttentiveWebhookDeduper, then the pipeline by the same key).
 */

export type AttentiveSignatureCheck = { ok: true } | { ok: false; reason: "missing" | "malformed" | "mismatch" | "stale" };

/** The header Attentive signs deliveries in. */
export const ATTENTIVE_SIGNATURE_HEADER = "x-attentive-hmac-sha256";
/** How long Attentive retries a delivery, plus an hour of slack; anything stamped earlier is a replay. */
export const ATTENTIVE_WEBHOOK_WINDOW_MS = 73 * 3_600_000;
/** Clock skew allowed for a delivery stamped in the future. */
export const ATTENTIVE_WEBHOOK_FUTURE_SKEW_MS = 5 * 60_000;
/** The largest body taken. A delivery holds one event, a few kilobytes at most. */
export const ATTENTIVE_WEBHOOK_MAX_BYTES = 256 * 1024;

const SIGNATURE = /^[0-9a-f]{64}$/i;

/** Unix milliseconds Attentive stamped an event with, or undefined when it isn't one. */
export function attentiveTimestamp(value: unknown): number | undefined {
  const ms = typeof value === "number" ? value : typeof value === "string" && /^[0-9]{1,16}$/.test(value.trim()) ? Number(value.trim()) : Number.NaN;
  return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
}

/**
 * Checks a delivery before anything acts on it: the signature over the raw
 * body, then the signed timestamp. `rawBody` must be the bytes as received.
 * Answer anything but ok with a 401 and process nothing.
 */
export function verifyAttentiveWebhook(secret: string, rawBody: string | Buffer, header: string | undefined | null, nowMs: number = Date.now()): AttentiveSignatureCheck {
  const key = typeof secret === "string" ? secret.trim() : "";
  if (!key || typeof header !== "string" || !header.trim()) return { ok: false, reason: "missing" };
  const sig = header.trim();
  if (sig.length > 128 || !SIGNATURE.test(sig)) return { ok: false, reason: "malformed" };
  const body = typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : rawBody;
  if (body.length > ATTENTIVE_WEBHOOK_MAX_BYTES) return { ok: false, reason: "malformed" };
  const expected = createHmac("sha256", key).update(body).digest();
  if (!timingSafeEqual(Buffer.from(sig, "hex"), expected)) return { ok: false, reason: "mismatch" };
  let stamped: number | undefined;
  try {
    const parsed = JSON.parse(body.toString("utf8")) as unknown;
    stamped = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? attentiveTimestamp((parsed as { timestamp?: unknown }).timestamp) : undefined;
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (stamped === undefined) return { ok: false, reason: "malformed" };
  if (stamped < nowMs - ATTENTIVE_WEBHOOK_WINDOW_MS || stamped > nowMs + ATTENTIVE_WEBHOOK_FUTURE_SKEW_MS) return { ok: false, reason: "stale" };
  return { ok: true };
}

/**
 * Remembers the events already taken, by event key, so a delivery Attentive
 * sends again (or one replayed inside the window) gives nothing the second
 * time. Bounded: the oldest are forgotten first, and the pipeline dedupes by
 * the same key after a restart.
 */
export class AttentiveWebhookDeduper {
  private readonly seen = new Set<string>();

  constructor(private readonly max = 10_000) {}

  /** The events not seen before, remembering them. */
  fresh<T extends { idempotencyKey: string }>(events: readonly T[]): T[] {
    const out: T[] = [];
    for (const event of events) {
      if (this.seen.has(event.idempotencyKey)) continue;
      this.seen.add(event.idempotencyKey);
      out.push(event);
      if (this.seen.size > this.max) this.seen.delete(this.seen.values().next().value!);
    }
    return out;
  }
}
