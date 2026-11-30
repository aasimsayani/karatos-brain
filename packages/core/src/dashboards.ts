/**
 * Saved dashboards: a named list of views, each a declarative spec (see
 * packages/retail/src/views.ts), with the last results worked out for them.
 * The store keeps the specs and the cached results only; working a view out
 * reads events, never writes them, and nothing here reaches a vendor.
 *
 * Every change bumps the dashboard's version. Results are saved against the
 * version they were worked out for, and only while it is still current, so
 * a refresh that finishes after an edit never overwrites the edit's results
 * with the old views'.
 */

/** Most dashboards one organization keeps. */
export const MAX_DASHBOARDS = 50;
/** Most views on one dashboard. */
export const MAX_DASHBOARD_VIEWS = 12;
export const MAX_DASHBOARD_NAME_CHARS = 120;

/** How a view's spec was made: matched from a question's words, built by Claude from a question, or sent as a spec. */
export type DashboardViewSource = "rules" | "claude" | "spec";

export interface DashboardView {
  id: string;
  /** The view spec, as validated when it was saved. */
  spec: Record<string, unknown>;
  /** The question it was built from, when it was. */
  question?: string;
  source: DashboardViewSource;
}

/** The last result of one view: its figures, why its data can't answer it, or that working it out failed. */
export interface DashboardViewResult {
  viewId: string;
  status: "ok" | "unanswerable" | "failed";
  result?: Record<string, unknown>;
  /** For unanswerable: each measure the data can't answer, and why. */
  problems?: { measure: string; code: string; message: string }[];
  /** For failed: what went wrong, in words with no business data. */
  error?: string;
}

export interface Dashboard {
  id: string;
  organizationId: string;
  name: string;
  views: DashboardView[];
  createdAt: string;
  updatedAt: string;
  /** Starts at 1 and goes up with every change. */
  version: number;
  /** When the results were last worked out; null until they first are. */
  refreshedAt: string | null;
  /** The version the results were worked out for. */
  refreshedVersion: number | null;
  results: DashboardViewResult[];
}

export interface DashboardChange {
  name: string;
  views: DashboardView[];
  updatedAt: string;
}

export interface DashboardStore {
  /** Saves a new dashboard unless the organization already has `max`. False when it has. */
  insert(dashboard: Dashboard, max: number): Promise<boolean>;
  get(organizationId: string, id: string): Promise<Dashboard | null>;
  /** Most recently changed first. */
  list(organizationId: string, limit: number): Promise<Dashboard[]>;
  /**
   * Changes the name and views and bumps the version, when the dashboard is
   * at `expectedVersion` (or any version, when null). Null when it doesn't
   * exist or has moved on.
   */
  update(organizationId: string, id: string, expectedVersion: number | null, change: DashboardChange): Promise<Dashboard | null>;
  /** Saves results worked out for `version`, only while the dashboard is still at it. False when it isn't, or is gone. */
  saveResults(organizationId: string, id: string, version: number, results: DashboardViewResult[], refreshedAt: string): Promise<boolean>;
  /** False when there was nothing to delete. */
  delete(organizationId: string, id: string): Promise<boolean>;
}

/** In-process DashboardStore for tests and local experiments. Records are copied in and out, as a database would. */
export class InMemoryDashboardStore implements DashboardStore {
  readonly dashboards = new Map<string, Dashboard>();

  private key = (organizationId: string, id: string) => `${organizationId}:${id}`;

  async insert(dashboard: Dashboard, max: number): Promise<boolean> {
    if (this.dashboards.has(this.key(dashboard.organizationId, dashboard.id))) throw new Error(`dashboard ${dashboard.id} already exists`);
    if ([...this.dashboards.values()].filter((d) => d.organizationId === dashboard.organizationId).length >= max) return false;
    this.dashboards.set(this.key(dashboard.organizationId, dashboard.id), structuredClone(dashboard));
    return true;
  }

  async get(organizationId: string, id: string): Promise<Dashboard | null> {
    const found = this.dashboards.get(this.key(organizationId, id));
    return found ? structuredClone(found) : null;
  }

  async list(organizationId: string, limit: number): Promise<Dashboard[]> {
    return [...this.dashboards.values()]
      .filter((d) => d.organizationId === organizationId)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || (a.id < b.id ? 1 : -1))
      .slice(0, Math.max(0, limit))
      .map((d) => structuredClone(d));
  }

  async update(organizationId: string, id: string, expectedVersion: number | null, change: DashboardChange): Promise<Dashboard | null> {
    const found = this.dashboards.get(this.key(organizationId, id));
    if (!found || (expectedVersion !== null && found.version !== expectedVersion)) return null;
    const next: Dashboard = { ...structuredClone(found), name: change.name, views: structuredClone(change.views), updatedAt: change.updatedAt, version: found.version + 1 };
    this.dashboards.set(this.key(organizationId, id), next);
    return structuredClone(next);
  }

  async saveResults(organizationId: string, id: string, version: number, results: DashboardViewResult[], refreshedAt: string): Promise<boolean> {
    const found = this.dashboards.get(this.key(organizationId, id));
    if (!found || found.version !== version) return false;
    this.dashboards.set(this.key(organizationId, id), { ...found, results: structuredClone(results), refreshedAt, refreshedVersion: version });
    return true;
  }

  async delete(organizationId: string, id: string): Promise<boolean> {
    return this.dashboards.delete(this.key(organizationId, id));
  }
}
