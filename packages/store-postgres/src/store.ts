import {
  DEFAULT_RAW_RETENTION_DAYS,
  IdentityCollisionError,
  keptFor,
  rawRetentionCutoff,
  sha256Json,
  sourceReferenceFor,
  type DeadLetter,
  type EntityKind,
  type EntityRef,
  type EventEnvelope,
  type EventSource,
  type Feedback,
  type IdentityLink,
  type MemoryStore,
  type ModelReasoningRecord,
  type NormalizedEntity,
  type KeepPolicy,
  type PurgeResult,
  type RawDataRetention,
  type BriefStore,
  type SavedBrief,
  type ReasoningRun,
  type Recommendation,
  type Signal,
  type StoredEvent,
  type ValueResult,
  valueResultProblem,
} from "@karatos/core";
import type { SqlClient } from "./client.js";

interface SignalRow {
  id: string;
  organization_id: string;
  kind: string;
  subject_kind: Signal["subject"]["kind"];
  subject_id: string;
  value: Signal["value"];
  confidence: string | number;
  derived_from_event_ids: string[];
  observed_at: Date | string;
}

interface EventRow {
  id: string;
  organization_id: string;
  source: string;
  type: string;
  occurred_at: Date | string;
  received_at: Date | string;
  idempotency_key: string;
  payload: Record<string, unknown>;
  source_record_id: string;
  source_url: string | null;
  payload_sha256: string;
  payload_cleared_at: Date | string | null;
  kept?: Record<string, unknown> | null;
}

/** Events read, given their kept fields and cleared together, per round of a purge with a policy. */
export const PURGE_KEEP_BATCH = 500;

interface EntityRow {
  organization_id: string;
  kind: string;
  id: string;
  attributes: Record<string, unknown>;
  source_event_ids: string[];
  updated_at: Date | string;
}

interface RecommendationRow {
  id: string;
  organization_id: string;
  summary: string;
  confidence: string | number;
  expected_impact: string;
  impact: Recommendation["impact"] | null;
  provenance: Recommendation["provenance"];
  degraded: boolean;
  created_at: Date | string;
  rule: string | null;
  ranking: Recommendation["ranking"] | null;
}

interface ReasoningRunRow {
  id: string;
  organization_id: string;
  started_at: Date | string;
  finished_at: Date | string;
  reasoners: string[];
  documentation: ReasoningRun["documentation"];
  degraded: boolean;
  recommendation_ids: string[];
  model_reasoning: ModelReasoningRecord | null;
}

interface FeedbackRow {
  recommendation_id: string;
  organization_id: string;
  outcome: Feedback["outcome"];
  note: string | null;
  actor: string;
  recorded_at: Date | string;
}

interface ValueResultRow {
  recommendation_id: string;
  organization_id: string;
  kind: ValueResult["kind"];
  cents: string | number;
  source: ValueResult["source"];
  measured_days: number | null;
  note: string | null;
  actor: string;
  recorded_at: Date | string;
}

const iso = (value: Date | string) => (value instanceof Date ? value.toISOString() : new Date(value).toISOString());

/** MemoryStore backed by the Brain A Postgres schema (supabase/migrations). */
export class PostgresMemoryStore implements MemoryStore, RawDataRetention, BriefStore {
  constructor(private readonly db: SqlClient) {}

  async appendEvent(event: EventEnvelope): Promise<{ inserted: boolean }> {
    const ref = sourceReferenceFor(event);
    const { rows } = await this.db.query(
      `insert into events (id, organization_id, source, type, occurred_at, received_at, idempotency_key, payload,
                           source_record_id, source_url, payload_sha256)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       on conflict (organization_id, source, idempotency_key) do nothing
       returning id`,
      [
        event.id,
        event.organizationId,
        event.source,
        event.type,
        event.occurredAt,
        event.receivedAt,
        event.idempotencyKey,
        JSON.stringify(event.payload),
        ref.recordId,
        ref.url ?? null,
        sha256Json(event.payload),
      ],
    );
    return { inserted: rows.length > 0 };
  }

  async getEvent(organizationId: string, id: string): Promise<StoredEvent | null> {
    const { rows } = await this.db.query<EventRow>("select * from events where organization_id = $1 and id = $2", [organizationId, id]);
    return rows[0] ? toStoredEvent(rows[0]) : null;
  }

  async eventsBetween(organizationId: string, types: readonly string[], from: string, to: string, limit: number): Promise<StoredEvent[]> {
    if (types.length === 0) return [];
    const { rows } = await this.db.query<EventRow>(
      `select * from events
       where organization_id = $1 and type = any($2::text[]) and occurred_at >= $3::timestamptz and occurred_at < $4::timestamptz
       order by occurred_at, id limit $5`,
      [organizationId, [...types], from, to, Math.max(0, Math.floor(limit))],
    );
    return rows.map(toStoredEvent);
  }

  async latestEventBefore(organizationId: string, types: readonly string[], before: string): Promise<StoredEvent | null> {
    if (types.length === 0) return null;
    const { rows } = await this.db.query<EventRow>(
      `select * from events
       where organization_id = $1 and type = any($2::text[]) and occurred_at < $3::timestamptz
       order by occurred_at desc, id desc limit 1`,
      [organizationId, [...types], before],
    );
    return rows[0] ? toStoredEvent(rows[0]) : null;
  }

  /**
   * Every system that has sent events of these types before `before`, with the newest one's time. A skip scan over
   * events_org_type_source_idx (organization_id, type, source, occurred_at desc): for each type, the next system after
   * the last one found, then the newest event of each type and system, so it costs one index probe per type and system,
   * never a pass over the events themselves, however many a store has.
   */
  async eventSources(organizationId: string, types: readonly string[], before: string, limit: number): Promise<EventSource[]> {
    const wanted = [...new Set(types)];
    const max = Math.max(0, Math.floor(limit));
    if (wanted.length === 0 || max === 0) return [];
    const { rows } = await this.db.query<{ type: string; source: string; last_at: Date | string }>(
      `with recursive seen (type, source) as (
         select t.type, (select min(e.source) from events e where e.organization_id = $1 and e.type = t.type)
         from unnest($2::text[]) as t (type)
         union all
         select s.type, (select min(e.source) from events e where e.organization_id = $1 and e.type = s.type and e.source > s.source)
         from seen s where s.source is not null
       )
       select type, source, last_at from (
         select s.type, s.source,
                (select e.occurred_at from events e
                 where e.organization_id = $1 and e.type = s.type and e.source = s.source and e.occurred_at < $3::timestamptz
                 order by e.occurred_at desc limit 1) as last_at
         from seen s where s.source is not null
       ) found
       where last_at is not null
       order by type, source
       limit $4`,
      [organizationId, wanted, before, max],
    );
    return rows.map((r) => ({ type: r.type, source: r.source, lastAt: iso(r.last_at) }));
  }

  /**
   * Clears raw vendor data older than the window: event payloads, dead-letter
   * input and uploaded file contents. Rows stay, with their ids, idempotency
   * keys, hashes and source references, so replays are still duplicates and
   * provenance still resolves. Each run is recorded in retention_runs.
   */
  async purgeRawData(organizationId: string, now: Date, retentionDays = DEFAULT_RAW_RETENTION_DAYS, keep?: KeepPolicy): Promise<PurgeResult> {
    const cutoff = rawRetentionCutoff(now, retentionDays).toISOString();
    const at = now.toISOString();
    const count = async (sql: string) => (await this.db.query<{ n: number }>(sql, [organizationId, cutoff, at])).rows[0]!.n;
    // Events of a type the policy names first, a batch at a time: each keeps its fields in the same update that clears
    // its payload, so none is cleared without them. A batch read is cleared before the next is read, so this ends.
    let eventsKept = 0;
    const keptTypes = keep ? Object.keys(keep) : [];
    while (keptTypes.length) {
      const { rows } = await this.db.query<{ id: string; type: string; payload: Record<string, unknown> }>(
        `select id, type, payload from events
         where organization_id = $1 and payload_cleared_at is null and received_at < $2::timestamptz and type = any($3::text[])
         order by received_at, id limit $4`,
        [organizationId, cutoff, keptTypes, PURGE_KEEP_BATCH],
      );
      if (rows.length === 0) break;
      const batch = rows.map((r) => ({ id: r.id, kept: keptFor(keep, r.type, r.payload) ?? {} }));
      const { rows: cleared } = await this.db.query<{ n: number }>(
        `with input as (
           select x ->> 'id' as id, x -> 'kept' as kept from jsonb_array_elements($4::jsonb) x
         ), cleared as (
           update events e set
             payload = jsonb_build_object('cleared', true, 'at', $3::text, 'reason', 'retention'),
             payload_cleared_at = $3::timestamptz,
             kept = input.kept
           from input
           where e.organization_id = $1 and e.id = input.id and e.payload_cleared_at is null and e.received_at < $2::timestamptz
           returning 1
         ) select count(*)::int as n from cleared`,
        [organizationId, cutoff, at, JSON.stringify(batch)],
      );
      eventsKept += cleared[0]!.n;
      if (rows.length < PURGE_KEEP_BATCH || cleared[0]!.n === 0) break;
    }
    // Every other event past the window: its payload cleared, nothing kept.
    const events =
      eventsKept +
      (await count(
        `with cleared as (
           update events set
             payload = jsonb_build_object('cleared', true, 'at', $3::text, 'reason', 'retention'),
             payload_cleared_at = $3::timestamptz
           where organization_id = $1 and payload_cleared_at is null and received_at < $2::timestamptz
           returning 1
         ) select count(*)::int as n from cleared`,
      ));
    // Dead letters that named no organization are this instance's too.
    const deadLetters = await count(
      `with cleared as (
         update dead_letter_events set
           raw = jsonb_build_object('cleared', true, 'at', $3::text, 'reason', 'retention'),
           raw_cleared_at = $3::timestamptz
         where (organization_id = $1 or organization_id is null) and raw_cleared_at is null and received_at < $2::timestamptz
         returning 1
       ) select count(*)::int as n from cleared`,
    );
    const fileImports = await count(
      `with cleared as (
         update file_imports set contents_cleared_at = $3::timestamptz
         where organization_id = $1 and contents_cleared_at is null and uploaded_at < $2::timestamptz
         returning 1
       ) select count(*)::int as n from cleared`,
    );
    await this.db.query(
      `insert into retention_runs (organization_id, ran_at, cutoff, retention_days, events_cleared, events_kept, dead_letters_cleared, file_imports_cleared)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [organizationId, at, cutoff, retentionDays, events, eventsKept, deadLetters, fileImports],
    );
    return { organizationId, ranAt: at, cutoff, retentionDays, events, eventsKept, deadLetters, fileImports };
  }

  async appendDeadLetter(deadLetter: DeadLetter): Promise<void> {
    await this.db.query(
      `insert into dead_letter_events (id, organization_id, source, reason, issues, raw, received_at, raw_sha256, source_record_id)
       values ($1, (select id from organizations where id = $2), $3, $4, $5, $6, $7, $8, $9)`,
      [
        deadLetter.id,
        deadLetter.organizationId ?? null,
        deadLetter.source ?? null,
        deadLetter.reason,
        JSON.stringify(deadLetter.issues),
        JSON.stringify(deadLetter.raw ?? null),
        deadLetter.receivedAt,
        sha256Json(deadLetter.raw),
        recordIdOf(deadLetter.raw),
      ],
    );
  }

  async upsertEntities(entities: NormalizedEntity[]): Promise<void> {
    for (const entity of entities) {
      await this.db.query(
        `insert into entities (organization_id, kind, id, attributes, source_event_ids, updated_at)
         values ($1, $2, $3, $4, $5, $6)
         on conflict (organization_id, kind, id) do update set
           attributes = excluded.attributes,
           source_event_ids = array(select distinct unnest(entities.source_event_ids || excluded.source_event_ids)),
           updated_at = excluded.updated_at
         where excluded.updated_at >= entities.updated_at`,
        [
          entity.organizationId,
          entity.ref.kind,
          entity.ref.id,
          JSON.stringify(entity.attributes),
          entity.sourceEventIds,
          entity.updatedAt,
        ],
      );
    }
  }

  async getEntity(organizationId: string, kind: EntityKind, id: string): Promise<NormalizedEntity | null> {
    const { rows } = await this.db.query<EntityRow>(
      "select * from entities where organization_id = $1 and kind = $2 and id = $3",
      [organizationId, kind, id],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      ref: { kind: row.kind, id: row.id },
      organizationId: row.organization_id,
      attributes: row.attributes,
      sourceEventIds: row.source_event_ids,
      updatedAt: iso(row.updated_at),
    };
  }

  async linkIdentity(link: IdentityLink): Promise<void> {
    await this.db.query(
      `insert into identities (organization_id, source, external_id, entity_kind, entity_id)
       values ($1, $2, $3, $4, $5)
       on conflict (organization_id, source, external_id) do nothing`,
      [link.organizationId, link.source, link.externalId, link.entity.kind, link.entity.id],
    );
    const existing = await this.resolveIdentity(link.organizationId, link.source, link.externalId);
    if (existing && (existing.kind !== link.entity.kind || existing.id !== link.entity.id)) {
      throw new IdentityCollisionError(link, existing);
    }
  }

  async resolveIdentity(organizationId: string, source: string, externalId: string): Promise<EntityRef | null> {
    const { rows } = await this.db.query<{ entity_kind: string; entity_id: string }>(
      "select entity_kind, entity_id from identities where organization_id = $1 and source = $2 and external_id = $3",
      [organizationId, source, externalId],
    );
    const row = rows[0];
    return row ? { kind: row.entity_kind, id: row.entity_id } : null;
  }

  async appendSignals(signals: Signal[]): Promise<void> {
    for (const s of signals) {
      await this.db.query(
        `insert into signals (id, organization_id, kind, subject_kind, subject_id, value, confidence, derived_from_event_ids, observed_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         on conflict (id) do nothing`,
        [
          s.id,
          s.organizationId,
          s.kind,
          s.subject.kind,
          s.subject.id,
          JSON.stringify(s.value),
          s.confidence,
          s.derivedFromEventIds,
          s.observedAt,
        ],
      );
    }
  }

  async recentSignals(organizationId: string, limit: number, kinds?: readonly string[]): Promise<Signal[]> {
    const { rows } = await this.db.query<SignalRow>(
      `select * from (
         select * from signals where organization_id = $1 ${kinds ? "and kind = any($3)" : ""} order by seq desc limit $2
       ) recent order by seq asc`,
      kinds ? [organizationId, limit, [...kinds]] : [organizationId, limit],
    );
    return rows.map((r) => ({
      id: r.id,
      organizationId: r.organization_id,
      kind: r.kind,
      subject: { kind: r.subject_kind, id: r.subject_id },
      value: r.value,
      confidence: Number(r.confidence),
      derivedFromEventIds: r.derived_from_event_ids,
      observedAt: iso(r.observed_at),
    }));
  }

  async saveRecommendations(recommendations: Recommendation[]): Promise<void> {
    for (const r of recommendations) {
      await this.db.query(
        `insert into recommendations (id, organization_id, summary, confidence, expected_impact, impact, provenance, degraded, created_at, rule, ranking)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         on conflict (id) do nothing`,
        [
          r.id,
          r.organizationId,
          r.summary,
          r.confidence,
          r.expectedImpact,
          r.impact ? JSON.stringify(r.impact) : null,
          JSON.stringify(r.provenance),
          r.degraded,
          r.createdAt,
          r.rule ?? null,
          r.ranking ? JSON.stringify(r.ranking) : null,
        ],
      );
    }
  }

  async listRecommendations(organizationId: string, limit: number): Promise<Recommendation[]> {
    const { rows } = await this.db.query<RecommendationRow>(
      "select * from recommendations where organization_id = $1 order by created_at desc, id desc limit $2",
      [organizationId, limit],
    );
    return rows.map(toRecommendation);
  }

  async getRecommendation(organizationId: string, id: string): Promise<Recommendation | null> {
    const { rows } = await this.db.query<RecommendationRow>(
      "select * from recommendations where organization_id = $1 and id = $2",
      [organizationId, id],
    );
    return rows[0] ? toRecommendation(rows[0]) : null;
  }

  async recordReasoningRun(run: ReasoningRun): Promise<void> {
    await this.db.query(
      `insert into reasoning_runs (id, organization_id, started_at, finished_at, reasoners, documentation, degraded, recommendation_ids, model_reasoning)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        run.id,
        run.organizationId,
        run.startedAt,
        run.finishedAt,
        run.reasoners,
        JSON.stringify(run.documentation),
        run.degraded,
        run.recommendationIds,
        run.modelReasoning ? JSON.stringify(run.modelReasoning) : null,
      ],
    );
  }

  async latestReasoningRun(organizationId: string): Promise<ReasoningRun | null> {
    // Read once at startup, so a scan of one organization's runs is fine without an index.
    const { rows } = await this.db.query<ReasoningRunRow>(
      "select * from reasoning_runs where organization_id = $1 order by finished_at desc, id desc limit 1",
      [organizationId],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      id: row.id,
      organizationId: row.organization_id,
      startedAt: iso(row.started_at),
      finishedAt: iso(row.finished_at),
      reasoners: row.reasoners,
      documentation: row.documentation,
      degraded: row.degraded,
      recommendationIds: row.recommendation_ids,
      ...(row.model_reasoning ? { modelReasoning: row.model_reasoning } : {}),
    };
  }

  async recordFeedback(feedback: Feedback): Promise<void> {
    await this.db.query(
      `insert into feedback (recommendation_id, organization_id, outcome, note, actor, recorded_at)
       values ($1, $2, $3, $4, $5, $6)`,
      [feedback.recommendationId, feedback.organizationId, feedback.outcome, feedback.note ?? null, feedback.actor, feedback.recordedAt],
    );
  }
  async recommendationsBetween(organizationId: string, from: string, to: string): Promise<Recommendation[]> {
    const { rows } = await this.db.query<RecommendationRow>(
      "select * from recommendations where organization_id = $1 and created_at >= $2 and created_at < $3 order by created_at, id",
      [organizationId, from, to],
    );
    return rows.map(toRecommendation);
  }

  async listFeedback(organizationId: string, recommendationIds: readonly string[]): Promise<Feedback[]> {
    const { rows } = await this.db.query<FeedbackRow>(
      "select * from feedback where organization_id = $1 and recommendation_id = any($2) order by recorded_at, id",
      [organizationId, [...recommendationIds]],
    );
    return rows.map((row) => ({
      recommendationId: row.recommendation_id,
      organizationId: row.organization_id,
      outcome: row.outcome,
      ...(row.note === null ? {} : { note: row.note }),
      actor: row.actor,
      recordedAt: iso(row.recorded_at),
    }));
  }

  async recordValueResult(result: ValueResult): Promise<void> {
    const problem = valueResultProblem(result);
    if (problem) throw new RangeError(problem);
    await this.db.query(
      `insert into value_results (organization_id, recommendation_id, kind, cents, source, measured_days, note, actor, recorded_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        result.organizationId,
        result.recommendationId,
        result.kind,
        result.cents,
        result.source,
        result.measuredDays ?? null,
        result.note ?? null,
        result.actor,
        result.recordedAt,
      ],
    );
  }

  async listValueResults(organizationId: string, recommendationIds: readonly string[]): Promise<ValueResult[]> {
    const { rows } = await this.db.query<ValueResultRow>(
      "select * from value_results where organization_id = $1 and recommendation_id = any($2) order by recorded_at, id",
      [organizationId, [...recommendationIds]],
    );
    return rows.map((row) => ({
      recommendationId: row.recommendation_id,
      organizationId: row.organization_id,
      kind: row.kind,
      cents: Number(row.cents),
      source: row.source,
      ...(row.measured_days === null ? {} : { measuredDays: row.measured_days as NonNullable<ValueResult["measuredDays"]> }),
      ...(row.note === null ? {} : { note: row.note }),
      actor: row.actor,
      recordedAt: iso(row.recorded_at),
    }));
  }


  async saveCheckpoint(organizationId: string, source: string, stream: string, cursor: string): Promise<void> {
    await this.db.query(
      `insert into sync_checkpoints (organization_id, source, stream, cursor, updated_at)
       values ($1, $2, $3, $4, now())
       on conflict (organization_id, source, stream) do update set cursor = excluded.cursor, updated_at = now()`,
      [organizationId, source, stream, cursor],
    );
  }

  async getCheckpoint(organizationId: string, source: string, stream: string): Promise<string | null> {
    const { rows } = await this.db.query<{ cursor: string | null }>(
      "select cursor from sync_checkpoints where organization_id = $1 and source = $2 and stream = $3",
      [organizationId, source, stream],
    );
    return rows[0]?.cursor ?? null;
  }

  async saveBrief(brief: SavedBrief): Promise<boolean> {
    const { rows } = await this.db.query(
      `insert into daily_briefs (organization_id, day, generated_at, brief) values ($1, $2::date, $3, $4)
       on conflict (organization_id, day) do nothing
       returning day`,
      [brief.organizationId, brief.date, brief.generatedAt, JSON.stringify(brief.brief)],
    );
    return rows.length > 0;
  }

  async getBrief(organizationId: string, date: string): Promise<SavedBrief | null> {
    const { rows } = await this.db.query<{ organization_id: string; day: string; generated_at: Date | string; brief: Record<string, unknown> }>(
      "select organization_id, to_char(day, 'YYYY-MM-DD') as day, generated_at, brief from daily_briefs where organization_id = $1 and day = $2::date",
      [organizationId, date],
    );
    const r = rows[0];
    return r ? { organizationId: r.organization_id, date: r.day, generatedAt: iso(r.generated_at), brief: r.brief } : null;
  }
}

/** The idempotency key a rejected input named, if any, so its source record can still be found. */
function recordIdOf(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null) return null;
  const key = (raw as Record<string, unknown>).idempotencyKey;
  return typeof key === "string" && key ? key : null;
}

function toStoredEvent(r: EventRow): StoredEvent {
  return {
    id: r.id,
    organizationId: r.organization_id,
    source: r.source,
    type: r.type,
    occurredAt: iso(r.occurred_at),
    receivedAt: iso(r.received_at),
    idempotencyKey: r.idempotency_key,
    payload: r.payload,
    sourceRef: { system: r.source, recordId: r.source_record_id, ...(r.source_url ? { url: r.source_url } : {}) },
    payloadSha256: r.payload_sha256,
    payloadClearedAt: r.payload_cleared_at === null ? null : iso(r.payload_cleared_at),
    ...(r.kept ? { kept: r.kept } : {}),
  };
}

function toRecommendation(row: RecommendationRow): Recommendation {
  return {
    id: row.id,
    organizationId: row.organization_id,
    summary: row.summary,
    confidence: Number(row.confidence),
    expectedImpact: row.expected_impact,
    ...(row.impact ? { impact: row.impact } : {}),
    provenance: row.provenance,
    degraded: row.degraded,
    createdAt: iso(row.created_at),
    ...(row.rule !== null ? { rule: row.rule } : {}),
    ...(row.ranking ? { ranking: row.ranking } : {}),
  };
}
