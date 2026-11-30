import type { Dashboard, DashboardChange, DashboardStore, DashboardViewResult } from "@karatos/core";
import type { SqlClient } from "./client.js";

type Time = Date | string;

interface DashboardRow {
  organization_id: string;
  id: string;
  name: string;
  views: Dashboard["views"];
  created_at: Time;
  updated_at: Time;
  version: number;
  refreshed_at: Time | null;
  refreshed_version: number | null;
  results: DashboardViewResult[];
}

const iso = (value: Time) => (value instanceof Date ? value.toISOString() : new Date(value).toISOString());

function toDashboard(r: DashboardRow): Dashboard {
  return {
    id: r.id,
    organizationId: r.organization_id,
    name: r.name,
    views: r.views,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
    version: r.version,
    refreshedAt: r.refreshed_at === null ? null : iso(r.refreshed_at),
    refreshedVersion: r.refreshed_version,
    results: r.results,
  };
}

/** Saved dashboards in Postgres (supabase/migrations/20261130000001_dashboards.sql). Each change is one statement. */
export class PostgresDashboardStore implements DashboardStore {
  constructor(private readonly db: SqlClient) {}

  async insert(d: Dashboard, max: number): Promise<boolean> {
    // The count and the insert are one statement, so two creates at once can't both slip past the cap.
    const { rows } = await this.db.query<{ id: string }>(
      `insert into dashboards (organization_id, id, name, views, created_at, updated_at, version, refreshed_at, refreshed_version, results)
       select $1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10::jsonb
       where (select count(*) from dashboards where organization_id = $1) < $11
       returning id`,
      [d.organizationId, d.id, d.name, JSON.stringify(d.views), d.createdAt, d.updatedAt, d.version, d.refreshedAt, d.refreshedVersion, JSON.stringify(d.results), max],
    );
    return rows.length === 1;
  }

  async get(organizationId: string, id: string): Promise<Dashboard | null> {
    const { rows } = await this.db.query<DashboardRow>("select * from dashboards where organization_id = $1 and id = $2", [organizationId, id]);
    return rows[0] ? toDashboard(rows[0]) : null;
  }

  async list(organizationId: string, limit: number): Promise<Dashboard[]> {
    const { rows } = await this.db.query<DashboardRow>("select * from dashboards where organization_id = $1 order by updated_at desc, id desc limit $2", [organizationId, Math.max(0, limit)]);
    return rows.map(toDashboard);
  }

  async update(organizationId: string, id: string, expectedVersion: number | null, change: DashboardChange): Promise<Dashboard | null> {
    const { rows } = await this.db.query<DashboardRow>(
      `update dashboards set name = $3, views = $4::jsonb, updated_at = $5, version = version + 1
       where organization_id = $1 and id = $2 and ($6::integer is null or version = $6::integer)
       returning *`,
      [organizationId, id, change.name, JSON.stringify(change.views), change.updatedAt, expectedVersion],
    );
    return rows[0] ? toDashboard(rows[0]) : null;
  }

  async saveResults(organizationId: string, id: string, version: number, results: DashboardViewResult[], refreshedAt: string): Promise<boolean> {
    const { rows } = await this.db.query<{ id: string }>(
      `update dashboards set results = $4::jsonb, refreshed_at = $5, refreshed_version = $3
       where organization_id = $1 and id = $2 and version = $3
       returning id`,
      [organizationId, id, version, JSON.stringify(results), refreshedAt],
    );
    return rows.length === 1;
  }

  async delete(organizationId: string, id: string): Promise<boolean> {
    const { rows } = await this.db.query<{ id: string }>("delete from dashboards where organization_id = $1 and id = $2 returning id", [organizationId, id]);
    return rows.length === 1;
  }
}
