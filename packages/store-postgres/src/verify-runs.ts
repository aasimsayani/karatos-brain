import type { SavedVerifyRun, VerifyOutcome, VerifyRunStore } from "@karatos/core";
import type { SqlClient } from "./client.js";

type Time = Date | string;

interface VerifyRunRow {
  organization_id: string;
  generated_at: Time;
  start_day: string;
  end_day: string;
  time_zone: string;
  matched: number;
  mismatched: number;
  unavailable: number;
  systems: { system: string; status: VerifyOutcome }[];
}

const iso = (value: Time) => (value instanceof Date ? value.toISOString() : new Date(value).toISOString());

/** Sync verification outcomes in the verify_runs table: times, days and each system's outcome, never a record. */
export class PostgresVerifyRunStore implements VerifyRunStore {
  constructor(private readonly db: SqlClient) {}

  async saveVerifyRun(run: SavedVerifyRun): Promise<void> {
    await this.db.query(
      `insert into verify_runs (organization_id, generated_at, start_day, end_day, time_zone, matched, mismatched, unavailable, systems)
       values ($1, $2, $3::date, $4::date, $5, $6, $7, $8, $9)`,
      [
        run.organizationId,
        run.generatedAt,
        run.startDay,
        run.endDay,
        run.timeZone,
        run.summary.match,
        run.summary.mismatch,
        run.summary.unavailable,
        JSON.stringify(run.systems.map(({ system, status }) => ({ system, status }))),
      ],
    );
  }

  async latestVerifyRun(organizationId: string): Promise<SavedVerifyRun | null> {
    const { rows } = await this.db.query<VerifyRunRow>(
      `select organization_id, generated_at, to_char(start_day, 'YYYY-MM-DD') as start_day, to_char(end_day, 'YYYY-MM-DD') as end_day,
              time_zone, matched, mismatched, unavailable, systems
         from verify_runs where organization_id = $1 order by generated_at desc, id desc limit 1`,
      [organizationId],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      organizationId: r.organization_id,
      generatedAt: iso(r.generated_at),
      startDay: r.start_day,
      endDay: r.end_day,
      timeZone: r.time_zone,
      summary: { match: Number(r.matched), mismatch: Number(r.mismatched), unavailable: Number(r.unavailable) },
      systems: r.systems.map(({ system, status }) => ({ system, status })),
    };
  }
}
