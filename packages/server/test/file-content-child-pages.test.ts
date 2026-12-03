import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DocumentIndex,
  InMemoryDocChunkStore,
  InMemoryFileContentStore,
  InMemoryStore,
  parseFileSearchExclusions,
  type EventEnvelope,
  type FileContentFetcher,
  type FileContentLimits,
  type FileContentSource,
  type FileContentStore,
} from "@karatos/core";
import { docMockFetch, notionDocMock, type NotionMockData } from "@karatos/connector-testkit";
import { notionConnector, notionContentFetcher } from "@karatos/connectors";
import { loadMigrations, migrate, PostgresDocChunkStore, PostgresFileContentStore, type SqlClient } from "@karatos/store-postgres";
import { createFileSearch, type FileSearch } from "../src/index.js";

/**
 * Notion child pages in file search: each child page (a child_page block)
 * is a document of its own, under its parent page, read again only when its
 * own last edit time changes. Through the real connector and fetcher
 * against the doc-derived Notion mock; every request is checked to be a read.
 */

const ORG = "example-jewelers";
const TOKEN = ["ntn", "y".repeat(46)].join("_");
const SOURCE = "1b2c3d4e-0000-4000-8000-00000000abcd";
const DB = "9f8e7d6c-0000-4000-8000-00000000dcba";
const PAGE = "aaaaaaaa-0000-4000-8000-000000000001";
const CHILD = "cccccccc-0000-4000-8000-000000000002";
const GRAND = "dddddddd-0000-4000-8000-000000000003";
const SIBLING = "eeeeeeee-0000-4000-8000-000000000004";
const GREAT = "ffffffff-0000-4000-8000-000000000005";
const INLINE = "abababab-0000-4000-8000-000000000006";
const E1 = "2026-11-01T10:00:00.000Z";
const E2 = "2026-11-05T10:00:00.000Z";
const MIGRATIONS_DIR = fileURLToPath(new URL("../../../supabase/migrations", import.meta.url));
const noSleep = async () => {};
const doc = (id: string) => `files/notion/notion:page:${id}`;

const para = (id: string, text: string) => ({ id, type: "paragraph", paragraph: { rich_text: [{ type: "text", plain_text: text }] } });
const childPage = (id: string, title: string, edited = E1, extra: Record<string, unknown> = {}) => ({ id, type: "child_page", child_page: { title }, has_children: true, last_edited_time: edited, ...extra });

/** A workspace with one database page, a child page under it and a grandchild under that. */
function workspace(blocks: Record<string, Record<string, unknown>[]> = {}) {
  const data: NotionMockData = {
    token: TOKEN,
    dataSources: [{ id: SOURCE, title: "Repair procedures", databaseId: DB, created_time: "2025-01-01T00:00:00.000Z", last_edited_time: E1, properties: { Status: { id: "s", name: "Status", type: "status" } } }],
    pages: { [SOURCE]: [{ id: PAGE, created_time: "2026-10-01T09:00:00.000Z", last_edited_time: E1, url: "https://www.notion.so/x", properties: {} }] },
    blocks: {
      [PAGE]: [
        { id: "h1", type: "heading_1", heading_1: { rich_text: [{ plain_text: "Re-tipping prongs" }] } },
        para("p1", "Check each prong under the loupe."),
        childPage(CHILD, "Ring sizing"),
        { id: INLINE, type: "child_database", child_database: { title: "Stock" }, has_children: true },
      ],
      [CHILD]: [para("p2", "Use the steel mandrel for sizing."), childPage(GRAND, "Half sizes")],
      [GRAND]: [para("p3", "Quarter sizes take a sizing bead.")],
      ...blocks,
    },
  };
  const mock = docMockFetch(notionDocMock(data));
  let unavailable = 0;
  // Notion's 503: the mock has no switch for it, so it is answered here, before the mock.
  const fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      if (unavailable > 0) {
        unavailable--;
        return new Response(JSON.stringify({ object: "error", status: 503, code: "service_unavailable", message: "Notion is unavailable." }), { status: 503, headers: { "content-type": "application/json" } });
      }
      return mock(input, init);
    },
    { calls: mock.calls },
  ) as typeof mock;
  const memory = new InMemoryStore();
  const importPages = async () => {
    for await (const batch of notionConnector({ token: TOKEN, fetch, sleep: noSleep, now: () => new Date("2026-11-10T00:00:00Z") }).historicalImport({ organizationId: ORG, cursor: null })) {
      for (const raw of batch.events as Omit<EventEnvelope, "organizationId" | "source">[]) await memory.appendEvent({ ...raw, organizationId: ORG, source: "notion", occurredAt: raw.occurredAt ?? raw.receivedAt });
    }
  };
  const fetcher = notionContentFetcher({ token: TOKEN, fetch, sleep: noSleep });
  const store = new InMemoryFileContentStore();
  const index = new InMemoryDocChunkStore();
  let t = Date.parse("2026-11-28T12:00:00Z");
  const files = (options: { limits?: Partial<FileContentLimits>; exclude?: string; sources?: FileContentSource[]; store?: FileContentStore; index?: InMemoryDocChunkStore | PostgresDocChunkStore; fetchers?: FileContentFetcher[] } = {}): FileSearch =>
    createFileSearch({
      index: new DocumentIndex({ store: options.index ?? index, organizationId: ORG, distinct: "document" }),
      memory,
      organizationId: ORG,
      exclusions: parseFileSearchExclusions(options.exclude ?? ""),
      content: { sources: options.sources ?? ["notion"], fetchers: options.fetchers ?? [fetcher], store: options.store ?? store, ...(options.limits ? { limits: options.limits } : {}) },
      now: () => new Date((t += 1000)),
    });
  /** The requests made since `from`, as "METHOD path". */
  const since = (from: number) => fetch.calls.slice(from).map((c) => `${c.method} ${new URL(c.url).pathname.replace("/v1", "")}`);
  const allReads = () => {
    for (const call of fetch.calls) expect(call.method === "GET" || /\/v1\/(search|data_sources\/[0-9a-f-]+\/query)$/.test(new URL(call.url).pathname), `${call.method} ${call.url}`).toBe(true);
  };
  return { data, fetch, memory, importPages, fetcher, store, index, files, since, allReads, setUnavailable: (n: number) => void (unavailable = n) };
}

const blocksOf = (data: NotionMockData, id: string) => data.blocks![id]!;
const titles = (hits: { title: string }[]) => hits.map((h) => h.title);

describe("Notion child pages in file search", () => {
  it("reads each child page as a document of its own, under its parent page, titled from its block", async () => {
    const w = workspace();
    await w.importPages();
    const from = w.fetch.calls.length;
    const counts = await w.files().sync();
    expect(counts).toMatchObject({ files: 4, bySystem: { notion: 4 }, content: { files: 3, fetched: 3, pages: 2, checked: 0, passedOver: 0, deferred: 0 } });
    // The page, its child and its grandchild, one listing each; the inline database is never asked for, and no child is checked on the sync that lists it.
    expect(w.since(from).sort()).toEqual([`GET /blocks/${PAGE}/children`, `GET /blocks/${CHILD}/children`, `GET /blocks/${GRAND}/children`]);
    const [child] = await w.files().search("steel mandrel sizing");
    expect(child).toMatchObject({
      title: "Ring sizing",
      kind: "page",
      fileId: `notion:page:${CHILD}`,
      folder: "Repair procedures / Re-tipping prongs",
      content: "file_text",
      modifiedAt: E1,
      link: `https://www.notion.so/${CHILD.replace(/-/g, "")}`,
    });
    expect((await w.files().search("quarter sizes sizing bead"))[0]).toMatchObject({ title: "Half sizes", folder: "Repair procedures / Re-tipping prongs / Ring sizing" });
    // Not glued into the parent: the parent's text names the child page by its title only.
    const rows = await w.store.list(ORG);
    expect(rows.map((r) => [r.documentId, r.parent ?? null, r.title ?? null, r.status])).toEqual([
      [doc(PAGE), null, null, "ok"],
      [doc(CHILD), doc(PAGE), "Ring sizing", "ok"],
      [doc(GRAND), doc(CHILD), "Half sizes", "ok"],
    ]);
    expect(rows[0]!.text).toBe("# Re-tipping prongs\nCheck each prong under the loupe.\nRing sizing\nStock");
    expect(rows[1]!.text).not.toContain("Quarter");
    w.allReads();
  });

  it("reads an unchanged child page no more: one GET of its block says it hasn't changed", async () => {
    const w = workspace();
    await w.importPages();
    await w.files().sync();
    const from = w.fetch.calls.length;
    const counts = await w.files().sync();
    expect(counts).toMatchObject({ embedded: 0, saved: 0, content: { fetched: 0, unchanged: 3, checked: 2, pages: 2 } });
    expect(w.since(from).sort()).toEqual([`GET /blocks/${CHILD}`, `GET /blocks/${GRAND}`]);
    w.allReads();
  });

  it("reads a changed child page again, alone, with its new title", async () => {
    const w = workspace();
    await w.importPages();
    await w.files().sync();
    blocksOf(w.data, PAGE)[2] = childPage(CHILD, "Ring sizes and stretching", E2);
    blocksOf(w.data, CHILD)[0] = para("p2", "Stretch a plain band on the ring stretcher.");
    const from = w.fetch.calls.length;
    const counts = await w.files().sync();
    // The child is checked and read; reading it lists the grandchild with its last edit time, unchanged, so the grandchild needs no check.
    expect(counts.content).toMatchObject({ fetched: 1, unchanged: 2, checked: 1 });
    expect(w.since(from)).toEqual([`GET /blocks/${CHILD}`, `GET /blocks/${CHILD}/children`]);
    const [hit] = await w.files().search("ring stretcher plain band");
    expect(hit).toMatchObject({ title: "Ring sizes and stretching", modifiedAt: E2 });
    expect(titles(await w.files().search("steel mandrel"))).not.toContain("Ring sizes and stretching");
    // The grandchild now sits under the new title.
    expect((await w.files().search("quarter sizes sizing bead"))[0]).toMatchObject({ title: "Half sizes", folder: "Repair procedures / Re-tipping prongs / Ring sizes and stretching" });
    // Not checked in a later sync, it keeps the title its last check read, not the one its unchanged parent listed.
    const noCheck: FileContentFetcher = { source: "notion", fetch: (c, l) => w.fetcher.fetch(c, l) };
    expect((await w.files({ fetchers: [noCheck] }).sync()).content).toMatchObject({ checked: 0, deferred: 2 });
    expect((await w.files().search("ring stretcher plain band"))[0]).toMatchObject({ title: "Ring sizes and stretching" });
  });

  it("keeps the child pages found before when a page's read stops at a limit before reaching them", async () => {
    const w = workspace();
    await w.importPages();
    await w.files().sync();
    // The page changes, and its new text runs past the character limit before its child page's block.
    blocksOf(w.data, PAGE).splice(1, 0, para("long", "Prong notes ".repeat(10)));
    w.data.pages[SOURCE]![0]!.last_edited_time = E2;
    await w.importPages();
    const counts = await w.files({ limits: { maxChars: 60 } }).sync();
    expect(counts.content).toMatchObject({ fetched: 1, pages: 2, dropped: 0 });
    const page = (await w.store.list(ORG)).find((r) => r.documentId === doc(PAGE))!;
    expect(page).toMatchObject({ truncated: true, children: [{ ref: `notion:page:${CHILD}`, title: "Ring sizing", version: `time:${E1}` }] });
    expect((await w.files().search("steel mandrel sizing"))[0]).toMatchObject({ title: "Ring sizing" });
  });

  it("drops a child page's text when the page it was found in is no longer kept at all", async () => {
    const w = workspace();
    await w.importPages();
    await w.files().sync();
    // A row left from a page that is gone from the store: nothing places it, and no top page holds it.
    await w.store.save(ORG, { documentId: doc(SIBLING), source: "notion", version: `time:${E1}`, status: "ok", text: "Orphaned notes", truncated: false, attempts: 0, bytes: 14, fetchedAt: E1, parent: doc(GREAT), title: "Orphan" });
    expect((await w.files().sync()).content).toMatchObject({ dropped: 1, pages: 2 });
    expect((await w.store.list(ORG)).map((r) => r.documentId)).not.toContain(doc(SIBLING));
  });

  it("never reads a page the events name as a child page, even when an exclusion leaves it out", async () => {
    const w = workspace();
    const PRIVATE = "12121212-0000-4000-8000-000000000008";
    const PRIV = "13131313-0000-4000-8000-000000000009";
    w.data.dataSources.push({ id: PRIVATE, title: "Private", databaseId: "14141414-0000-4000-8000-00000000000a", created_time: "2025-01-01T00:00:00.000Z", last_edited_time: E1, properties: { Status: { id: "s", name: "Status", type: "status" } } });
    w.data.pages[PRIVATE] = [{ id: PRIV, created_time: "2026-10-01T09:00:00.000Z", last_edited_time: E1, url: "https://www.notion.so/y", properties: {} }];
    w.data.blocks![PRIV] = [para("p9", "Salary notes")];
    blocksOf(w.data, CHILD).push(childPage(PRIV, "Salaries"));
    await w.importPages();
    const from = w.fetch.calls.length;
    expect((await w.files({ exclude: "notion:Private" }).sync()).content).toMatchObject({ pages: 2, passedOver: 1 });
    expect(w.since(from)).not.toContain(`GET /blocks/${PRIV}/children`);
    expect((await w.store.list(ORG)).map((r) => r.documentId)).not.toContain(doc(PRIV));
  });

  it("drops a child page moved to the trash, and the pages under it", async () => {
    const w = workspace();
    await w.importPages();
    await w.files().sync();
    blocksOf(w.data, PAGE)[2] = childPage(CHILD, "Ring sizing", E2, { in_trash: true });
    const counts = await w.files().sync();
    expect(counts).toMatchObject({ files: 2, dropped: 2, content: { checked: 1, pages: 0, dropped: 2 } });
    expect((await w.store.list(ORG)).map((r) => r.documentId)).toEqual([doc(PAGE)]);
    expect(titles(await w.files().search("steel mandrel quarter sizes"))).not.toEqual(expect.arrayContaining(["Ring sizing"]));
    expect(titles(await w.files().search("quarter sizes sizing bead"))).not.toContain("Half sizes");
  });

  it("drops a child page its parent no longer holds, when the parent is read again, with nothing checked", async () => {
    const w = workspace();
    await w.importPages();
    await w.files().sync();
    w.data.blocks![PAGE] = blocksOf(w.data, PAGE).filter((b) => b.id !== CHILD);
    w.data.pages[SOURCE]![0]!.last_edited_time = E2;
    await w.importPages();
    const from = w.fetch.calls.length;
    const counts = await w.files().sync();
    expect(counts.content).toMatchObject({ fetched: 1, checked: 0, pages: 0, dropped: 2 });
    expect(w.since(from)).toEqual([`GET /blocks/${PAGE}/children`]);
    expect((await w.store.list(ORG)).map((r) => r.documentId)).toEqual([doc(PAGE)]);
    expect(counts.files).toBe(2);
  });

  it("drops a child page that is no longer shared (404) or is no longer a page", async () => {
    const w = workspace();
    blocksOf(w.data, PAGE).push(childPage(SIBLING, "Stone setting"));
    w.data.blocks![SIBLING] = [para("p5", "Tighten bezels with a pusher.")];
    await w.importPages();
    await w.files().sync();
    // The child page's block is nowhere Notion will show: it answers 404. The sibling's block is a paragraph now.
    w.data.blocks![PAGE] = blocksOf(w.data, PAGE).filter((b) => b.id !== CHILD && b.id !== SIBLING);
    w.data.blocks!.holder = [{ ...para(SIBLING, "not a page"), last_edited_time: E2 }];
    const counts = await w.files().sync();
    expect(counts.content).toMatchObject({ checked: 2, pages: 0, dropped: 3 });
    expect((await w.store.list(ORG)).map((r) => r.documentId)).toEqual([doc(PAGE)]);
  });

  it("removes child pages' text when their parent is excluded, and never reads a page under an excluded one", async () => {
    const w = workspace();
    await w.importPages();
    const from = w.fetch.calls.length;
    // Excluding a page's title leaves out the pages inside it, not the page itself.
    expect((await w.files({ exclude: "notion:Ring sizing" }).sync()).content).toMatchObject({ fetched: 2, pages: 1 });
    expect(w.since(from)).not.toContain(`GET /blocks/${GRAND}/children`);
    expect((await w.store.list(ORG)).map((r) => r.documentId)).toEqual([doc(PAGE), doc(CHILD)]);
    await w.files().sync();
    expect((await w.store.list(ORG)).map((r) => r.documentId)).toEqual([doc(PAGE), doc(CHILD), doc(GRAND)]);
    // Excluding the database removes the page and every child page under it, text and passages.
    const counts = await w.files({ exclude: "notion:Repair procedures" }).sync();
    expect(counts).toMatchObject({ files: 1, content: { files: 0, dropped: 3 } });
    expect(await w.store.list(ORG)).toEqual([]);
    expect((await w.files().search("steel mandrel quarter sizes loupe")).filter((h) => h.kind === "page")).toEqual([]);
  });

  it("drops child pages' text and passages when Notion content is turned off", async () => {
    const w = workspace();
    await w.importPages();
    await w.files().sync();
    const counts = await w.files({ sources: [] }).sync();
    expect(counts).toMatchObject({ files: 1, content: { dropped: 3 } });
    expect(await w.store.list(ORG)).toEqual([]);
    expect((await w.files().search("steel mandrel quarter sizes loupe")).filter((h) => h.kind === "page")).toEqual([]);
  });

  it("resumes: a child page past the sync's limits waits, found by its title, and is read on a later sync", async () => {
    const w = workspace();
    await w.importPages();
    const one = { limits: { maxFilesPerSync: 1 } };
    expect((await w.files(one).sync()).content).toMatchObject({ fetched: 1, deferred: 1, pages: 1 });
    // The page keeps the child pages it holds, so the one not read is found again while the page doesn't change.
    expect(await w.store.list(ORG)).toEqual([expect.objectContaining({ documentId: doc(PAGE), children: [{ ref: `notion:page:${CHILD}`, title: "Ring sizing", version: `time:${E1}` }] })]);
    // Found by its title before its text is read.
    expect((await w.files().search("ring sizing")).find((h) => h.fileId === `notion:page:${CHILD}`)).toMatchObject({ title: "Ring sizing", content: "metadata", folder: "Repair procedures / Re-tipping prongs" });
    expect((await w.files(one).sync()).content).toMatchObject({ fetched: 1, checked: 0, unchanged: 1, deferred: 1, pages: 2 });
    expect((await w.files(one).sync()).content).toMatchObject({ fetched: 1, checked: 1, unchanged: 2, deferred: 0, pages: 2 });
    expect((await w.files().search("quarter sizes sizing bead"))[0]).toMatchObject({ title: "Half sizes", content: "file_text" });
    expect((await w.files(one).sync()).content).toMatchObject({ fetched: 0, unchanged: 3 });
  });

  it("reads a page reached twice, or through a loop, once", async () => {
    const w = workspace({
      // The grandchild is also on the page itself, and holds its own parent and the database page: a loop.
      [GRAND]: [para("p3", "Quarter sizes take a sizing bead."), childPage(CHILD, "Ring sizing"), childPage(PAGE, "Re-tipping prongs"), childPage(GRAND, "Half sizes")],
    });
    blocksOf(w.data, PAGE).push(childPage(GRAND, "Half sizes"));
    await w.importPages();
    const from = w.fetch.calls.length;
    const counts = await w.files().sync();
    expect(counts.content).toMatchObject({ fetched: 3, pages: 2, passedOver: 3 });
    expect(w.since(from).filter((c) => c.endsWith("/children")).sort()).toEqual([`GET /blocks/${PAGE}/children`, `GET /blocks/${CHILD}/children`, `GET /blocks/${GRAND}/children`]);
    // Reached first from the page itself, so it sits under it.
    expect((await w.files().search("quarter sizes sizing bead"))[0]).toMatchObject({ title: "Half sizes", folder: "Repair procedures / Re-tipping prongs" });
    expect((await w.store.list(ORG)).find((r) => r.documentId === doc(GRAND))!.parent).toBe(doc(PAGE));
    expect((await w.files().sync()).content).toMatchObject({ fetched: 0, checked: 2, pages: 2 });
  });

  it("stops at the depth limit for nested child pages", async () => {
    const w = workspace({ [GRAND]: [para("p3", "Quarter sizes take a sizing bead."), childPage(GREAT, "Eternity bands")], [GREAT]: [para("p4", "Eternity bands can't be resized.")] });
    await w.importPages();
    const from = w.fetch.calls.length;
    expect((await w.files({ limits: { maxPageDepth: 2 } }).sync()).content).toMatchObject({ fetched: 3, pages: 2, passedOver: 1 });
    expect(w.since(from)).not.toContain(`GET /blocks/${GREAT}/children`);
    expect(titles(await w.files().search("eternity bands resized"))).not.toContain("Eternity bands");
    // Three levels by default: the great-grandchild is read.
    expect((await w.files().sync()).content).toMatchObject({ fetched: 1, pages: 3, passedOver: 0 });
    expect((await w.files().search("eternity bands resized"))[0]).toMatchObject({ title: "Eternity bands", folder: "Repair procedures / Re-tipping prongs / Ring sizing / Half sizes" });
    // Lowering the limit again drops it.
    expect((await w.files({ limits: { maxPageDepth: 2 } }).sync()).content).toMatchObject({ pages: 2, dropped: 1 });
    expect((await w.store.list(ORG)).map((r) => r.documentId)).not.toContain(doc(GREAT));
  });

  it("checks so many child pages a sync, least recently checked first, and the rest keep their text", async () => {
    const w = workspace();
    blocksOf(w.data, PAGE).push(childPage(SIBLING, "Stone setting"));
    w.data.blocks![SIBLING] = [para("p5", "Tighten bezels with a pusher.")];
    await w.importPages();
    await w.files().sync();
    const checkedIn = async () => {
      const from = w.fetch.calls.length;
      const counts = await w.files({ limits: { maxChecksPerSync: 1 } }).sync();
      return { counts: counts.content, checked: w.since(from).filter((c) => !c.endsWith("/children")) };
    };
    const first = await checkedIn();
    expect(first.counts).toMatchObject({ checked: 1, deferred: 2, pages: 3 });
    const second = await checkedIn();
    const third = await checkedIn();
    expect([...first.checked, ...second.checked, ...third.checked].sort()).toEqual([`GET /blocks/${CHILD}`, `GET /blocks/${GRAND}`, `GET /blocks/${SIBLING}`]);
    // Unchecked pages keep their text and stay searchable.
    expect((await w.files().search("bezels pusher"))[0]).toMatchObject({ title: "Stone setting", content: "file_text" });
  });

  it("leaves the rest for the next sync when Notion rate-limits (429) or is unavailable (503), keeping the text read before", async () => {
    const w = workspace();
    await w.importPages();
    await w.files().sync();
    blocksOf(w.data, PAGE)[2] = childPage(CHILD, "Ring sizing", E2);
    blocksOf(w.data, CHILD)[0] = para("p2", "Size with the brass mandrel now.");
    // 429 past the client's three retries, on the first check: the rest wait.
    w.data.rateLimited = 4;
    expect((await w.files().sync()).content).toMatchObject({ checked: 1, fetched: 0, failed: 0, deferred: 2, unchanged: 1, pages: 2 });
    expect((await w.files().search("steel mandrel"))[0]).toMatchObject({ title: "Ring sizing" });
    // 503 on the read: the check passes, the read and the rest are put off.
    const fetcherCalls: string[] = [];
    const flaky: FileContentFetcher = {
      source: "notion",
      check: (ref) => w.fetcher.check!(ref),
      fetch: async (candidate, limits) => {
        fetcherCalls.push(candidate.ref);
        if (candidate.ref === `notion:page:${CHILD}`) w.setUnavailable(1);
        return w.fetcher.fetch(candidate, limits);
      },
    };
    expect((await w.files({ fetchers: [flaky] }).sync()).content).toMatchObject({ checked: 1, fetched: 0, failed: 0, deferred: 2, unchanged: 1 });
    expect(fetcherCalls).toEqual([`notion:page:${CHILD}`]);
    expect((await w.store.list(ORG)).find((r) => r.documentId === doc(CHILD))!.text).toContain("steel mandrel");
    // Nothing in the way: read.
    expect((await w.files().sync()).content).toMatchObject({ fetched: 1, unchanged: 2 });
    expect((await w.files().search("brass mandrel"))[0]).toMatchObject({ title: "Ring sizing" });
    expect(w.memory.deadLetters).toHaveLength(0);
  });

  it("keeps a child page's text when its check fails for another reason, and when the fetcher can't check", async () => {
    const w = workspace();
    await w.importPages();
    await w.files().sync();
    const broken: FileContentFetcher = { source: "notion", fetch: (c, l) => w.fetcher.fetch(c, l), check: async () => Promise.reject(new Error("odd reply")) };
    expect((await w.files({ fetchers: [broken] }).sync()).content).toMatchObject({ checked: 2, deferred: 2, failed: 0, pages: 2, dropped: 0 });
    const noCheck: FileContentFetcher = { source: "notion", fetch: (c, l) => w.fetcher.fetch(c, l) };
    expect((await w.files({ fetchers: [noCheck] }).sync()).content).toMatchObject({ checked: 0, deferred: 2, pages: 2, dropped: 0 });
    expect((await w.files().search("quarter sizes sizing bead"))[0]).toMatchObject({ title: "Half sizes", content: "file_text" });
    expect(w.memory.deadLetters).toHaveLength(0);
  });

  it("dead-letters a child page whose read fails, keeps its last text, and gives up after the attempt limit", async () => {
    const w = workspace();
    await w.importPages();
    await w.files().sync();
    blocksOf(w.data, PAGE)[2] = childPage(CHILD, "Ring sizing", E2);
    const failing: FileContentFetcher = {
      source: "notion",
      check: (ref) => w.fetcher.check!(ref),
      fetch: async (candidate, limits) => {
        if (candidate.ref === `notion:page:${CHILD}`) throw new Error("unreadable block");
        return w.fetcher.fetch(candidate, limits);
      },
    };
    const limits = { maxAttempts: 2 };
    expect((await w.files({ fetchers: [failing], limits }).sync()).content).toMatchObject({ failed: 1, pages: 2 });
    expect((await w.files({ fetchers: [failing], limits }).sync()).content).toMatchObject({ failed: 1 });
    expect((await w.files({ fetchers: [failing], limits }).sync()).content).toMatchObject({ failed: 0, givenUp: 1, pages: 2 });
    expect(w.memory.deadLetters.map((d) => d.raw)).toEqual([
      expect.objectContaining({ documentId: doc(CHILD), attempt: 1, version: `time:${E2}` }),
      expect.objectContaining({ documentId: doc(CHILD), attempt: 2 }),
    ]);
    const row = (await w.store.list(ORG)).find((r) => r.documentId === doc(CHILD))!;
    expect(row).toMatchObject({ status: "failed", attempts: 2, parent: doc(PAGE), title: "Ring sizing" });
    expect(row.text).toContain("steel mandrel");
    expect((await w.files().search("quarter sizes sizing bead"))[0]).toMatchObject({ title: "Half sizes" });
  });
});

describe("Notion child pages in Postgres, across a restart", () => {
  let db: PGlite;
  let client: SqlClient;
  beforeAll(async () => {
    db = new PGlite();
    client = {
      query: async <T>(text: string, params?: unknown[]) =>
        params?.length ? { rows: (await db.query<T>(text, params)).rows } : { rows: ((await db.exec(text)).at(-1)?.rows ?? []) as T[] },
    };
    await migrate(client, await loadMigrations(MIGRATIONS_DIR));
    await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers')", [ORG]);
  });
  afterAll(() => db.close());

  it("keeps child pages' parents, titles and checks, so a restarted instance reads nothing unchanged", async () => {
    const w = workspace();
    await w.importPages();
    const stores = () => ({ store: new PostgresFileContentStore(client), index: new PostgresDocChunkStore(client, "files") });
    expect((await w.files({ ...stores(), limits: { maxFilesPerSync: 2 } }).sync()).content).toMatchObject({ fetched: 2, deferred: 1, pages: 2 });
    expect((await new PostgresFileContentStore(client).list(ORG)).map((r) => [r.documentId, r.parent ?? null, r.title ?? null, r.children?.map((c) => c.title) ?? null])).toEqual([
      [doc(PAGE), null, null, ["Ring sizing"]],
      [doc(CHILD), doc(PAGE), "Ring sizing", ["Half sizes"]],
    ]);
    const from = w.fetch.calls.length;
    expect(await w.files(stores()).sync()).toMatchObject({ content: { fetched: 1, unchanged: 2, checked: 1 } });
    expect(w.since(from).sort()).toEqual([`GET /blocks/${CHILD}`, `GET /blocks/${GRAND}/children`]);
    const restarted = w.files(stores());
    expect((await restarted.search("quarter sizes sizing bead"))[0]).toMatchObject({ title: "Half sizes", folder: "Repair procedures / Re-tipping prongs / Ring sizing" });
    expect(await restarted.sync()).toMatchObject({ embedded: 0, saved: 0, content: { fetched: 0, unchanged: 3, checked: 2 } });
    const rows = await new PostgresFileContentStore(client).list(ORG);
    expect(rows.every((r) => r.parent === undefined || r.checkedAt !== undefined)).toBe(true);
  });
});
