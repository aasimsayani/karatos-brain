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

export async function readJson(req: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, "request body too large");
    chunks.push(chunk as Buffer);
  }
  if (size === 0) throw new HttpError(400, "request body must be JSON");
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "request body must be JSON");
  }
}

/**
 * A path segment as the id it encodes. Clients encode ids (recommendation
 * ids carry colons, entity ids spaces), so the route has to decode them
 * before looking anything up; a malformed escape is the caller's mistake.
 */
export function idFrom(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, "the id in the path isn't validly encoded");
  }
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
