import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { ZodError } from "zod";

/** An error a route answers with its own status and message. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

const hasNul = (text: string) => text.includes("\0");

/**
 * JSON.parse with every NUL character taken out of keys and string values.
 * Postgres can't store a NUL in text or jsonb, so a signed delivery from a
 * vendor or from Slack that carries one would otherwise fail as a 500 and be
 * retried for ever. Only for bodies we don't own; our own API refuses them.
 */
export function parseJsonWithoutNul(text: string): unknown {
  return JSON.parse(text, (_key, value: unknown) => {
    if (typeof value === "string") return hasNul(value) ? value.replaceAll("\0", "") : value;
    if (typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).some(hasNul)) {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k.replaceAll("\0", ""), v]));
    }
    return value;
  });
}

export async function readJson(req: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, "request body too large");
    chunks.push(chunk as Buffer);
  }
  if (size === 0) throw new HttpError(400, "request body must be JSON");
  let nul = false;
  let parsed: unknown;
  try {
    // Postgres can't store a NUL character in text or jsonb, so a body that
    // carries one, in a key or a value, is refused here rather than failing
    // as a 500 deep in a store.
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"), (key, value: unknown) => {
      if (hasNul(key) || (typeof value === "string" && hasNul(value))) nul = true;
      return value;
    });
  } catch (error) {
    if (error instanceof RangeError) throw new HttpError(400, "request body is nested too deeply");
    throw new HttpError(400, "request body must be JSON");
  }
  if (nul) throw new HttpError(400, "request body must not contain NUL characters");
  return parsed;
}

/**
 * A path segment as the id it encodes. Clients encode ids (recommendation
 * ids carry colons, entity ids spaces), so the route has to decode them
 * before looking anything up; a malformed escape is the caller's mistake.
 */
export function idFrom(segment: string): string {
  let id: string;
  try {
    id = decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, "the id in the path isn't validly encoded");
  }
  // No stored id holds a NUL, and Postgres refuses one in a query, so it would otherwise be a 500.
  if (hasNul(id)) throw new HttpError(400, "the id in the path isn't validly encoded");
  return id;
}

/** A zod error's issues as { path, message } pairs for a 400's details. */
export const issuesOf = (error: ZodError) => error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));

/** Longest bearer token compared; anything longer is refused outright. Instance keys are 64 characters. */
const MAX_KEY_BYTES = 512;

/** Zero-pads to a fixed width so the comparison takes the same time whatever the token's length. */
function padded(bytes: Buffer): Buffer {
  const out = Buffer.alloc(MAX_KEY_BYTES);
  bytes.copy(out);
  return out;
}

/** Whether the request carries exactly this bearer key, compared in constant time. */
export function authorized(req: IncomingMessage, apiKey: string): boolean {
  const header = req.headers.authorization ?? "";
  const match = /^Bearer (.+)$/.exec(header);
  if (!match?.[1]) return false;
  const given = Buffer.from(match[1], "utf8");
  const expected = Buffer.from(apiKey, "utf8");
  if (given.length > MAX_KEY_BYTES || expected.length > MAX_KEY_BYTES) return false;
  // Compare fixed-width buffers in constant time first, so timing never reveals the key's length or contents;
  // the length check then rejects a token that only matched because of the padding.
  const same = timingSafeEqual(padded(given), padded(expected));
  return same && given.length === expected.length;
}
