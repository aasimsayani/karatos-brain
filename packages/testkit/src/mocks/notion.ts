import { checkDocMock, type DocMock, type DocMockModule, type DocMockResponse } from "../doc-mock.js";

/**
 * Notion's API (version 2026-03-11) endpoints for searching data sources,
 * reading one data source's schema, querying its pages, listing a block's
 * children (a page's blocks), retrieving one block (a child page is a
 * `child_page` block, with its title and last edit time), retrieving one
 * page (a database row, with every property) and retrieving one database
 * (its title and the data sources its rows are queried through), built from
 * the API reference. Data is synthetic. Like Notion, the mock returns every
 * property of a page when the query names none, and only the named ones
 * when it does, so a test can show the connector never asks for a title or
 * text property.
 */
const API = "https://api.notion.com/v1";
const DOCS = "https://developers.notion.com/reference";
const VERSION = "2026-03-11";

export interface NotionMockProperty {
  id: string;
  name: string;
  type: string;
  [config: string]: unknown;
}

export interface NotionMockSource {
  id: string;
  title: string;
  databaseId: string;
  created_time: string;
  last_edited_time: string;
  in_trash?: boolean;
  /** The schema, by property name, as Notion keys it. */
  properties: Record<string, NotionMockProperty>;
}

export interface NotionMockPage {
  id: string;
  created_time: string;
  last_edited_time: string;
  url: string;
  in_trash?: boolean;
  /** Property values by property name: each `{ id, type, [type]: value }`. */
  properties: Record<string, Record<string, unknown>>;
}

export interface NotionMockData {
  /** Data sources shared with the connection. */
  dataSources: NotionMockSource[];
  /** Pages by data source id. */
  pages: Record<string, NotionMockPage[]>;
  /**
   * Databases by id, for GET /databases/{id}: an inline database (a
   * `child_database` block's id) and the data sources in it, which must be
   * in `dataSources` for their rows to be queried. A database missing here
   * answers 404; one in `forbidden` answers 403.
   */
  databases?: Record<string, { title: string; dataSources: string[]; in_trash?: boolean }>;
  /** Ids (databases or data sources) that answer 403, as when the connection lacks access. */
  forbidden?: string[];
  /**
   * Blocks by their parent's id (a page's or a block's), each `{ id, type,
   * has_children, [type]: … }`, optionally with its own `last_edited_time` and
   * `in_trash`. A child page is a `child_page` block, `{ title }`, whose id is
   * the page's, and its own blocks are listed by that id; an inline database
   * is a `child_database` block, `{ title }`.
   */
  blocks?: Record<string, Record<string, unknown>[]>;
  /** The token the mock accepts. Any bearer token is accepted when absent. */
  token?: string;
  /** Rows per page the mock caps at, to exercise paging. Defaults to 100. */
  pageCap?: number;
  /** The most results one query returns, as Notion stops at 10,000. */
  resultLimit?: number;
  /** How many of the next requests answer 429, each with Retry-After `retryAfter` seconds (default 1). */
  rateLimited?: number;
  retryAfter?: string;
}

const error = (status: number, code: string, message: string): DocMockResponse => ({ status, body: { object: "error", status, code, message, request_id: "test-request" } });
const QUERY_KEYS = new Set(["filter", "sorts", "start_cursor", "page_size", "is_archived", "result_type"]);
const SEARCH_KEYS = new Set(["query", "filter", "sort", "start_cursor", "page_size"]);

export function notionDocMock(data: NotionMockData): DocMock {
  const denied = (request: { headers: Headers }): DocMockResponse | null => {
    if (data.token !== undefined && request.headers.get("authorization") !== `Bearer ${data.token}`) return error(401, "unauthorized", "API token is invalid.");
    if (request.headers.get("notion-version") !== VERSION) return error(400, "missing_version", "Notion-Version header failed validation.");
    if (data.rateLimited) {
      data.rateLimited--;
      return { ...error(429, "rate_limited", "You have been rated limited. Please try again in a few minutes."), headers: { "Retry-After": data.retryAfter ?? "1" } };
    }
    return null;
  };
  const source = (id: string | undefined) => data.dataSources.find((s) => s.id === id);
  const parse = (body: string): Record<string, unknown> | null => {
    try {
      const value: unknown = JSON.parse(body);
      return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
  /** Cursors look like Notion's: an opaque string the mock reads back. */
  const paged = <T>(rows: T[], body: Record<string, unknown>, extra: Record<string, unknown> = {}): DocMockResponse => {
    const size = body.page_size ?? 100;
    if (typeof size !== "number" || !Number.isInteger(size) || size < 1 || size > 100) return error(400, "validation_error", "body.page_size should be a number between 1 and 100.");
    const raw = body.start_cursor;
    const start = raw === undefined ? 0 : Number(/^cursor-(\d+)$/.exec(String(raw))?.[1] ?? NaN);
    if (!Number.isInteger(start)) return error(400, "validation_error", "body.start_cursor should be a valid cursor.");
    const end = start + Math.min(size, data.pageCap ?? 100);
    const more = end < rows.length;
    return { status: 200, body: { object: "list", results: rows.slice(start, end), next_cursor: more ? `cursor-${end}` : null, has_more: more, type: "page_or_data_source", page_or_data_source: {}, ...extra } };
  };
  const full = (s: NotionMockSource) => ({
    object: "data_source",
    id: s.id,
    title: [{ type: "text", text: { content: s.title, link: null }, plain_text: s.title, href: null }],
    description: [],
    parent: { type: "database_id", database_id: s.databaseId },
    database_parent: { type: "page_id", page_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
    is_inline: false,
    in_trash: s.in_trash ?? false,
    created_time: s.created_time,
    last_edited_time: s.last_edited_time,
    created_by: { object: "user", id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
    last_edited_by: { object: "user", id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
    properties: s.properties,
    icon: null,
    cover: null,
    url: `https://www.notion.so/${s.id.replace(/-/g, "")}`,
    public_url: null,
  });
  /** A database page as Notion shows it, with every property. */
  const pageShown = (p: NotionMockPage, s: NotionMockSource) => ({
    object: "page",
    id: p.id,
    created_time: p.created_time,
    last_edited_time: p.last_edited_time,
    in_trash: p.in_trash ?? false,
    is_archived: false,
    parent: { type: "data_source_id", data_source_id: s.id, database_id: s.databaseId },
    url: p.url,
    public_url: null,
    properties: p.properties,
  });
  /** A block as Notion shows it, with the fields every block has. */
  const shown = (b: Record<string, unknown>, parent: string) => ({
    object: "block",
    parent: { type: "block_id", block_id: parent },
    created_time: "2026-11-01T10:00:00.000Z",
    last_edited_time: "2026-11-01T10:00:00.000Z",
    in_trash: false,
    has_children: false,
    ...b,
  });
  return checkDocMock({
    integration: "notion",
    baseUrl: API,
    source: { url: `${DOCS}/intro`, title: "Notion API reference", retrievedOn: "2026-11-07", version: VERSION },
    auth: "bearer",
    assumptions: [
      "Search with the data_source filter returns full data source objects with their properties",
      "filter_properties takes the decoded property id, and properties not named are left out of each page",
      "A query sorted by last_edited_time ascending keeps that order across its pages",
      "A query that reaches the result limit ends with has_more false and request_status incomplete",
      "A data source that isn't shared answers 404 object_not_found",
      "A 429 carries Retry-After as whole seconds",
      "A page's id is a block id: GET /blocks/{page id}/children lists its top-level blocks, 100 a page at most, and a block with has_children true is listed again by its own id",
      "Each text block holds its text as rich_text items with plain_text; a table_row holds cells of rich_text; a child_page holds its title",
      "A child_page block's id is the child page's id, and its blocks are listed by that id; a child_database block holds the inline database's title, and its pages aren't listed as blocks",
      "A child_page block's last_edited_time is the child page's last edit time, so it changes when the child's text does; GET /blocks/{id} answers the same block, with in_trash true once the page is in the trash",
      "An inline database in a page shared with the connection is shared too, so search with the data_source filter lists it",
      "A child_database block's id is the inline database's id; GET /databases/{id} answers its title and data_sources (each id and name), and its rows are queried through each data source",
      "A database row is a page: GET /pages/{id} answers it with every property, in_trash and last_edited_time; a relation or people property lists 25 items at most, with has_more past that",
      "The title property's id is title, so filter_properties=title keeps only a row's title",
      "A query leaves out pages in the trash",
      "A database or data source the connection can see but may not read answers 403 restricted_resource",
    ],
    routes: [
      {
        method: "POST",
        path: "/search",
        documentedAt: `${DOCS}/post-search`,
        respond(request) {
          const no = denied(request);
          if (no) return no;
          const body = parse(request.body);
          if (!body || Object.keys(body).some((k) => !SEARCH_KEYS.has(k))) return error(400, "validation_error", "body failed validation.");
          const filter = body.filter as { property?: unknown; value?: unknown } | undefined;
          const rows = filter?.property === "object" && filter.value === "data_source" ? data.dataSources.map(full) : [];
          return paged(rows, body);
        },
      },
      {
        method: "GET",
        path: "/data_sources/{data_source_id}",
        documentedAt: `${DOCS}/retrieve-a-data-source`,
        respond(request, params) {
          const no = denied(request);
          if (no) return no;
          if (data.forbidden?.includes(params.data_source_id ?? "")) return error(403, "restricted_resource", "Insufficient permissions for this endpoint.");
          const s = source(params.data_source_id);
          if (!s) return error(404, "object_not_found", `Could not find data_source with ID: ${params.data_source_id}. Make sure the relevant pages and databases are shared with your integration.`);
          return { status: 200, body: full(s) };
        },
      },
      {
        method: "POST",
        path: "/data_sources/{data_source_id}/query",
        documentedAt: `${DOCS}/query-a-data-source`,
        respond(request, params) {
          const no = denied(request);
          if (no) return no;
          if (data.forbidden?.includes(params.data_source_id ?? "")) return error(403, "restricted_resource", "Insufficient permissions for this endpoint.");
          const s = source(params.data_source_id);
          if (!s) return error(404, "object_not_found", `Could not find data_source with ID: ${params.data_source_id}.`);
          const body = parse(request.body);
          if (!body || Object.keys(body).some((k) => !QUERY_KEYS.has(k))) return error(400, "validation_error", "body failed validation.");
          let rows = [...(data.pages[s.id] ?? [])];
          const filter = body.filter as { timestamp?: unknown; last_edited_time?: { on_or_after?: unknown } } | undefined;
          if (filter !== undefined) {
            const after = filter.timestamp === "last_edited_time" ? filter.last_edited_time?.on_or_after : undefined;
            if (typeof after !== "string" || Number.isNaN(Date.parse(after))) return error(400, "validation_error", "body.filter failed validation.");
            rows = rows.filter((p) => Date.parse(p.last_edited_time) >= Date.parse(after));
          }
          const sorts = body.sorts as { timestamp?: unknown; direction?: unknown }[] | undefined;
          if (sorts?.[0]?.timestamp === "last_edited_time") rows.sort((a, b) => (Date.parse(a.last_edited_time) - Date.parse(b.last_edited_time)) * (sorts[0]!.direction === "descending" ? -1 : 1));
          const limit = data.resultLimit ?? 10_000;
          const incomplete = rows.length > limit;
          rows = rows.slice(0, limit);
          const named = request.url.searchParams.getAll("filter_properties");
          // Pages in the trash are left out of a query, as Notion does by default.
          const shown = rows.filter((p) => p.in_trash !== true).map((p) => ({
            ...pageShown(p, s),
            // No properties named means every property, as Notion does.
            properties: Object.fromEntries(Object.entries(p.properties).filter(([name, v]) => named.length === 0 || named.includes(name) || named.includes(decodeURIComponent(String(v.id))))),
          }));
          return paged(shown, body, { request_status: incomplete ? { type: "incomplete", incomplete_reason: "query_result_limit_reached" } : { type: "complete" } });
        },
      },
      {
        method: "GET",
        path: "/blocks/{block_id}/children",
        documentedAt: DOCS,
        respond(request, params) {
          const no = denied(request);
          if (no) return no;
          const query = request.url.searchParams;
          if ([...query.keys()].some((k) => k !== "page_size" && k !== "start_cursor")) return error(400, "validation_error", "query failed validation.");
          const children = data.blocks?.[params.block_id ?? ""];
          if (!children) return error(404, "object_not_found", `Could not find block with ID: ${params.block_id}. Make sure the relevant pages and databases are shared with your integration.`);
          const size = query.get("page_size");
          const body: Record<string, unknown> = { ...(size !== null ? { page_size: Number(size) } : {}), ...(query.has("start_cursor") ? { start_cursor: query.get("start_cursor") } : {}) };
          const rows = children.map((b) => shown(b, params.block_id ?? ""));
          const reply = paged(rows, body);
          return reply.status === 200 ? { ...reply, body: { ...(reply.body as Record<string, unknown>), type: "block", block: {} } } : reply;
        },
      },
      {
        method: "GET",
        path: "/pages/{page_id}",
        documentedAt: DOCS,
        respond(request, params) {
          const no = denied(request);
          if (no) return no;
          if ([...request.url.searchParams.keys()].length) return error(400, "validation_error", "query failed validation.");
          for (const s of data.dataSources) {
            const p = (data.pages[s.id] ?? []).find((row) => row.id === params.page_id);
            if (p) return { status: 200, body: pageShown(p, s) };
          }
          return error(404, "object_not_found", `Could not find page with ID: ${params.page_id}. Make sure the relevant pages and databases are shared with your integration.`);
        },
      },
      {
        method: "GET",
        path: "/databases/{database_id}",
        documentedAt: DOCS,
        respond(request, params) {
          const no = denied(request);
          if (no) return no;
          if ([...request.url.searchParams.keys()].length) return error(400, "validation_error", "query failed validation.");
          const id = params.database_id ?? "";
          if (data.forbidden?.includes(id)) return error(403, "restricted_resource", "Insufficient permissions for this endpoint.");
          const d = data.databases?.[id];
          if (!d) return error(404, "object_not_found", `Could not find database with ID: ${id}. Make sure the relevant pages and databases are shared with your integration.`);
          return {
            status: 200,
            body: {
              object: "database",
              id,
              title: [{ type: "text", text: { content: d.title, link: null }, plain_text: d.title, href: null }],
              description: [],
              parent: { type: "page_id", page_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
              is_inline: true,
              in_trash: d.in_trash ?? false,
              created_time: "2026-10-01T09:00:00.000Z",
              last_edited_time: "2026-10-01T09:00:00.000Z",
              data_sources: d.dataSources.map((sid) => ({ id: sid, name: data.dataSources.find((s) => s.id === sid)?.title ?? "" })),
              icon: null,
              cover: null,
              url: `https://www.notion.so/${id.replace(/-/g, "")}`,
              public_url: null,
            },
          };
        },
      },
      {
        method: "GET",
        path: "/blocks/{block_id}",
        documentedAt: `${DOCS}/retrieve-a-block`,
        respond(request, params) {
          const no = denied(request);
          if (no) return no;
          if ([...request.url.searchParams.keys()].length) return error(400, "validation_error", "query failed validation.");
          for (const [parent, children] of Object.entries(data.blocks ?? {})) {
            const block = children.find((b) => b.id === params.block_id);
            if (block) return { status: 200, body: shown(block, parent) };
          }
          return error(404, "object_not_found", `Could not find block with ID: ${params.block_id}. Make sure the relevant pages and databases are shared with your integration.`);
        },
      },
    ],
  });
}

export default {
  integration: "notion",
  covers: "Notion's search, retrieve data source, query data source, block children, retrieve block, retrieve page and retrieve database endpoints (API version 2026-03-11)",
  watchPages: [`${DOCS}/intro`, `${DOCS}/post-search`, `${DOCS}/retrieve-a-data-source`, `${DOCS}/query-a-data-source`, DOCS, `${DOCS}/retrieve-a-block`],
  docMocks: () => [notionDocMock({ dataSources: [], pages: {} })],
} satisfies DocMockModule;
