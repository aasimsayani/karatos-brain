import { createHash } from "node:crypto";
import type { EventEnvelope } from "./events.js";

/**
 * Slim copy. Brain A keeps the cleaned-up facts (entities, links), the
 * signals and recommendations built on them, and a reference back to each
 * source record. Raw vendor data (event payloads, dead-lettered input,
 * uploaded file contents) is cleared once it is older than the retention
 * window. The client's own systems stay the source of truth: anything that
 * needs the raw detail later re-reads it there through the source reference.
 *
 * Durable history. Reports that look back further than the window (sales
 * pace, the money list, marketing return, views) would quietly shrink once
 * the payloads they read were cleared. So a purge can be given a KeepPolicy:
 * for each event type such a report reads, the few payload fields it needs
 * (amounts, SKUs, channels, record ids and the customer references signals
 * already hold). Those fields are copied into the event's `kept` record as the
 * payload is cleared; everything else goes. See
 * docs/architecture/data-retention.md for the list.
 */

/** How long raw vendor data is kept, in days, unless an instance sets RAW_RETENTION_DAYS. */
export const DEFAULT_RAW_RETENTION_DAYS = 30;
export const MIN_RAW_RETENTION_DAYS = 1;
export const MAX_RAW_RETENTION_DAYS = 365;

const DAY_MS = 86_400_000;

/** Where a record lives in the client's own system, so a person can open the original. */
export interface SourceReference {
  /** The source system's id, e.g. "shopify". Same as the event's source. */
  system: string;
  /** The vendor's own id for the record. */
  recordId: string;
  /** A link to the record in the vendor's app, when the connector knows one. */
  url?: string;
}

/** What a cleared payload is replaced with. The row, its ids, key, hash and source reference stay. */
export interface ClearedPayload {
  [key: string]: unknown;
  cleared: true;
  at: string;
  reason: "retention";
}

/** An event as stored, with what survives retention. */
export interface StoredEvent extends EventEnvelope {
  sourceRef: SourceReference;
  /** SHA-256 of the payload as first stored, kept after the payload is cleared. */
  payloadSha256: string;
  /** When the payload was cleared, or null while it is still held. */
  payloadClearedAt: string | null;
  /**
   * The payload fields retention kept when it cleared the payload, by the KeepPolicy it ran with. Absent while the
   * payload is held, and for a cleared event whose type the policy doesn't name (or one cleared before policies).
   */
  kept?: Record<string, unknown>;
}

/** One payload field kept: its name, or for a record or a list of records, its name and the fields kept from each. */
export type KeptField = string | { readonly field: string; readonly fields: readonly KeptField[] };

/** For each event type, the payload fields a purge keeps. A type left out keeps nothing. */
export type KeepPolicy = Readonly<Record<string, readonly KeptField[]>>;

/** What one purge did. Every purge is recorded so the owner can see it ran. */
export interface PurgeResult {
  organizationId: string;
  ranAt: string;
  /** Raw data received before this time was cleared. */
  cutoff: string;
  retentionDays: number;
  events: number;
  /** Of the events cleared, how many kept fields by the policy the purge ran with. */
  eventsKept: number;
  deadLetters: number;
  fileImports: number;
}

/** A store that can clear raw vendor data past the retention window. */
export interface RawDataRetention {
  /**
   * Clears raw vendor data for one organization that is older than the
   * window. Idempotent: rows already cleared are left alone and not counted.
   * Never deletes a row and never touches entities, signals, recommendations,
   * decisions, outcomes, memories, links, sync runs or audit rows. With a
   * policy, each event of a type it names keeps those fields (see keptFields)
   * in the same step that clears its payload, so no event is cleared without
   * them.
   */
  purgeRawData(organizationId: string, now: Date, retentionDays?: number, keep?: KeepPolicy): Promise<PurgeResult>;
}

/** Throws unless days is a whole number from 1 to 365. */
export function assertRetentionDays(days: number): number {
  if (!Number.isInteger(days) || days < MIN_RAW_RETENTION_DAYS || days > MAX_RAW_RETENTION_DAYS) {
    throw new RangeError(`raw retention must be a whole number of days from ${MIN_RAW_RETENTION_DAYS} to ${MAX_RAW_RETENTION_DAYS}`);
  }
  return days;
}

/** Raw data received strictly before this moment is past the window. Exactly `days` old is still kept. */
export function rawRetentionCutoff(now: Date, days: number = DEFAULT_RAW_RETENTION_DAYS): Date {
  return new Date(now.getTime() - assertRetentionDays(days) * DAY_MS);
}

export function isRawExpired(receivedAt: string, now: Date, days: number = DEFAULT_RAW_RETENTION_DAYS): boolean {
  return Date.parse(receivedAt) < rawRetentionCutoff(now, days).getTime();
}

export function clearedPayload(at: Date): ClearedPayload {
  return { cleared: true, at: at.toISOString(), reason: "retention" };
}

export function isClearedPayload(value: unknown): value is ClearedPayload {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return v.cleared === true && v.reason === "retention" && typeof v.at === "string";
}

const isScalar = (v: unknown): v is string | number | boolean | null => v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean";
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The fields of a payload a policy keeps, and nothing else. A named field is kept when it holds a string, number,
 * true or false, null, or a list of those; a field with `fields` keeps those fields of the record it holds, or of each
 * record in the list it holds (anything else in that list becomes null, so the list keeps its length). A field the
 * payload doesn't have stays absent.
 */
export function keptFields(payload: Record<string, unknown>, fields: readonly KeptField[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    const name = typeof f === "string" ? f : f.field;
    if (!Object.hasOwn(payload, name)) continue;
    const v = payload[name];
    if (typeof f === "string") {
      if (isScalar(v)) out[name] = v;
      else if (Array.isArray(v) && v.every(isScalar)) out[name] = [...v];
    } else if (Array.isArray(v)) out[name] = v.map((item) => (isRecord(item) ? keptFields(item, f.fields) : isScalar(item) ? item : null));
    else if (isRecord(v)) out[name] = keptFields(v, f.fields);
    else if (isScalar(v)) out[name] = v;
  }
  return out;
}

/** What a purge keeps of one event's payload by the policy: null when the policy doesn't name its type. */
export function keptFor(policy: KeepPolicy | undefined, type: string, payload: Record<string, unknown>): Record<string, unknown> | null {
  if (!policy || !Object.hasOwn(policy, type)) return null;
  return keptFields(isRecord(payload) ? payload : {}, policy[type]!);
}

/**
 * An event as a report reads it: when retention cleared its payload but kept fields, those fields stand in for the
 * payload. Every other event comes back as it is. `payloadClearedAt` still says it was cleared.
 */
export function durableEvent(event: StoredEvent): StoredEvent {
  return event.payloadClearedAt !== null && event.kept !== undefined ? { ...event, payload: event.kept } : event;
}

/** True when nothing of an event's payload can be read: it was cleared and nothing was kept. */
export function payloadGone(event: StoredEvent): boolean {
  return event.payloadClearedAt !== null && event.kept === undefined;
}

/** Key order doesn't change the hash. */
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, stable((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

export function sha256Json(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(stable(value ?? null))).digest("hex");
}

/**
 * The source record behind an event: what the connector declared, else the
 * first payload id in the source's own namespace (e.g. "shopify:order:123"),
 * else the idempotency key, which every event has.
 */
export function sourceReferenceFor(event: EventEnvelope): SourceReference {
  const system = event.source;
  if (event.sourceRecord) {
    return { system, recordId: event.sourceRecord.id, ...(event.sourceRecord.url ? { url: event.sourceRecord.url } : {}) };
  }
  const prefix = `${system}:`;
  const named = Object.values(event.payload).find((v): v is string => typeof v === "string" && v.startsWith(prefix) && v.length > prefix.length);
  return { system, recordId: named ?? event.idempotencyKey };
}
