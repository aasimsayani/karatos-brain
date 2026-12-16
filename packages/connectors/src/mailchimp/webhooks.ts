import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { type PingVerifier } from "@karatos/core";

/**
 * Mailchimp audience webhooks. Mailchimp signs a delivery only when the
 * webhook is made with signing on (see verifyMailchimpSignature), so the
 * only proof one came from Mailchimp is a secret the instance put in the
 * webhook URL when registering it (`?key=<MAILCHIMP_WEBHOOK_SECRET>`).
 * A delivery is a prompt to sync the audience, not data: it carries the
 * member's email address and merge fields, which are never kept.
 */

export type MailchimpWebhookCheck = { ok: true } | { ok: false; reason: "missing" | "mismatch" };

const MIN_SECRET_LENGTH = 32;
const sha = (value: string) => createHash("sha256").update(value, "utf8").digest();

/**
 * Checks the `key` query parameter of a delivery's URL against the secret,
 * in constant time (both are hashed first, so their lengths don't leak).
 * Anything but ok must be answered 401. Mailchimp also sends a GET to the
 * URL when the webhook is created; answer that 200 only when this passes.
 */
export function verifyMailchimpWebhook(secret: string, url: string | URL): MailchimpWebhookCheck {
  if (!secret || secret.length < MIN_SECRET_LENGTH) return { ok: false, reason: "missing" };
  let given: string | null;
  try {
    given = new URL(url, "https://webhook.invalid").searchParams.get("key");
  } catch {
    return { ok: false, reason: "missing" };
  }
  if (!given) return { ok: false, reason: "missing" };
  return timingSafeEqual(sha(given), sha(secret)) ? { ok: true } : { ok: false, reason: "mismatch" };
}

export const MAILCHIMP_WEBHOOK_TYPES = ["subscribe", "unsubscribe", "profile", "upemail", "cleaned", "campaign"] as const;
export type MailchimpWebhookType = (typeof MAILCHIMP_WEBHOOK_TYPES)[number];

export interface MailchimpWebhookEvent {
  type: MailchimpWebhookType;
  listId: string;
  /** ISO time Mailchimp fired it. */
  time: string | undefined;
}

const LIST_ID = /^[A-Za-z0-9]{1,32}$/;

/**
 * What a verified delivery is about, from its form-encoded body: its type,
 * audience and time, and nothing about the member. A delivery for an
 * audience not in `listIds` (when given), or not shaped like one, is null.
 */
export function mailchimpWebhookEvent(body: string, listIds?: readonly string[]): MailchimpWebhookEvent | null {
  if (typeof body !== "string" || body.length > 64_000) return null;
  const form = new URLSearchParams(body);
  const type = MAILCHIMP_WEBHOOK_TYPES.find((t) => t === form.get("type"));
  const listId = form.get("data[list_id]") ?? "";
  if (!type || !LIST_ID.test(listId) || (listIds && !listIds.includes(listId))) return null;
  // Mailchimp writes fired_at as "YYYY-MM-DD HH:MM:SS" in UTC.
  const fired = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(form.get("fired_at") ?? "") ? Date.parse(`${form.get("fired_at")!.replace(" ", "T")}Z`) : Number.NaN;
  return { type, listId, time: Number.isNaN(fired) ? undefined : new Date(fired).toISOString() };
}

export type MailchimpSignatureCheck = { ok: true } | { ok: false; reason: "missing" | "malformed" | "mismatch" | "stale" };

/** How far a signed delivery's timestamp may be from now, as Mailchimp's guide asks: five minutes. */
export const MAILCHIMP_SIGNATURE_TOLERANCE_SECONDS = 5 * 60;
const MAX_SIGNATURE_HEADER = 512;

const allDigits = (value: string) => {
  if (value.length === 0 || value.length > 12) return false;
  for (const ch of value) if (ch < "0" || ch > "9") return false;
  return true;
};
const allHex = (value: string) => {
  for (const ch of value) if (!((ch >= "0" && ch <= "9") || (ch >= "a" && ch <= "f") || (ch >= "A" && ch <= "F"))) return false;
  return true;
};

/**
 * Checks X-Mailchimp-Signature on a webhook made with signing turned on:
 * `t=<unix seconds>,v1=<hex>`, where the hex is the HMAC-SHA256 of
 * `<t>.<raw body>` keyed with the webhook's signing secret. Compared in
 * constant time; a timestamp more than five minutes from now is stale. The
 * header is read with split and loops, never a pattern.
 */
export function verifyMailchimpSignature(signingSecret: string, rawBody: string | Buffer, header: string | undefined, nowSeconds: number = Math.floor(Date.now() / 1000)): MailchimpSignatureCheck {
  if (!signingSecret || !header) return { ok: false, reason: "missing" };
  if (header.length > MAX_SIGNATURE_HEADER) return { ok: false, reason: "malformed" };
  let timestamp: string | undefined;
  let signature: string | undefined;
  for (const part of header.split(",")) {
    const at = part.indexOf("=");
    if (at < 1) return { ok: false, reason: "malformed" };
    const name = part.slice(0, at).trim();
    const value = part.slice(at + 1).trim();
    if (name === "t") {
      if (timestamp !== undefined || !allDigits(value)) return { ok: false, reason: "malformed" };
      timestamp = value;
    } else if (name === "v1") {
      if (signature !== undefined || value.length !== 64 || !allHex(value)) return { ok: false, reason: "malformed" };
      signature = value;
    }
  }
  if (timestamp === undefined || signature === undefined) return { ok: false, reason: "malformed" };
  const body = typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : rawBody;
  const expected = createHmac("sha256", signingSecret).update(`${timestamp}.`, "utf8").update(body).digest();
  if (!timingSafeEqual(Buffer.from(signature, "hex"), expected)) return { ok: false, reason: "mismatch" };
  if (Math.abs(nowSeconds - Number(timestamp)) > MAILCHIMP_SIGNATURE_TOLERANCE_SECONDS) return { ok: false, reason: "stale" };
  return { ok: true };
}

/**
 * Mailchimp's pings to the instance's webhook route. Every request must
 * carry the URL's ?key= secret; when the webhook was made with signing on
 * (MAILCHIMP_WEBHOOK_SIGNING_SECRET set), a POST must also carry a valid
 * X-Mailchimp-Signature. A verified POST about an audience change prompts an
 * early incremental sync; the member's details in it are never read. A GET
 * with the right key is answered 200, for a check of the URL.
 */
export function mailchimpPing(options: { secret: string; signingSecret?: string }): PingVerifier {
  const keyOk = (query: URLSearchParams) => verifyMailchimpWebhook(options.secret, `?${query.toString()}`).ok;
  return {
    pingChallenge(query) {
      return keyOk(query) ? { status: 200, text: "ok" } : { status: 401, text: "unauthorized" };
    },
    verifyPing(request) {
      if (!keyOk(request.query)) return { ok: false };
      if (options.signingSecret !== undefined && !verifyMailchimpSignature(options.signingSecret, request.raw, request.header("x-mailchimp-signature"), Math.floor(request.now.getTime() / 1000)).ok) return { ok: false };
      return { ok: true, sync: mailchimpWebhookEvent(request.raw.toString("utf8")) !== null };
    },
  };
}
