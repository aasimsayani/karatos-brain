import { describe, expect, it } from "vitest";
import { DocumentIndex, fileDocuments, fileHit, sha256Json, type SearchableDocument, type StoredEvent } from "@karatos/core";
import { PostgresDocChunkStore, type SqlClient } from "../src/index.js";
import { freshDatabase } from "./helpers.js";

/** The business's files as a second corpus in doc_chunks, beside the documentation. */

const ORG = "example-jewelers";
const OTHER = "other-jewelers";
const T1 = "2026-11-20T10:00:00.000Z";
const AT = "2026-11-28T12:00:00.000Z";

let n = 0;
const driveFile = (id: string, name: string, kind: string, extra: Record<string, unknown> = {}): StoredEvent => {
  const payload = { fileId: `gdrive:file:${id}`, name, kind, modifiedAt: T1, ...extra };
  n++;
  return { id: `evt_${n}`, organizationId: ORG, source: "google_workspace", type: "document.file_updated", occurredAt: T1, receivedAt: T1, idempotencyKey: `g:${n}`, payload, sourceRef: { system: "google_workspace", recordId: `g:${n}` }, payloadSha256: sha256Json(payload), payloadClearedAt: null };
};
const FILES = () => fileDocuments([driveFile("hr", "HR", "folder"), driveFile("a", "Employee handbook", "document", { parentId: "gdrive:file:hr" }), driveFile("b", "Gold price list", "spreadsheet")]).documents;

const DOCS: SearchableDocument[] = [{ id: "docs/integrations/ups.md", title: "UPS tracking", version: "sha256:aaaaaaaaaaaa", source: "docs/integrations/ups.md", text: "# UPS tracking\n\n## Handbook\n\nThe employee handbook for UPS tracking settings." }];

async function database(pgvector: boolean): Promise<SqlClient> {
  const { client } = await freshDatabase({ pgvector });
  await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers'), ($2, 'Other Jewelers')", [ORG, OTHER]);
  return client;
}

describe("file search migration", () => {
  it("adds a corpus to the registry and passages, details to the registry, and one HNSW index per corpus", async () => {
    const client = await database(true);
    const { rows } = await client.query<{ indexname: string; indexdef: string }>("select indexname, indexdef from pg_indexes where tablename = 'doc_chunks' and indexdef like '%hnsw%' order by indexname");
    expect(rows.map((r) => r.indexname)).toEqual(["doc_chunks_files_local_hash_hnsw", "doc_chunks_local_hash_hnsw"]);
    expect(rows[0]!.indexdef).toContain("WHERE ((embedder = 'local-hash-v1'::text) AND (corpus = 'files'::text))");
    await expect(client.query("insert into documentation_registry (organization_id, document_id, title, expected_version, corpus) values ($1, 'x', 'X', 'v', 'mail')", [ORG])).rejects.toThrow(/corpus_check/);
    await expect(client.query("insert into documentation_registry (organization_id, document_id, title, expected_version, details) values ($1, 'x', 'X', 'v', '[]'::jsonb)", [ORG])).rejects.toThrow(/details_check/);
  });

  it("works without pgvector too", async () => {
    const client = await database(false);
    const { rows } = await client.query<{ column_name: string }>("select column_name from information_schema.columns where table_name = 'documentation_registry' and column_name in ('corpus', 'details') order by column_name");
    expect(rows.map((r) => r.column_name)).toEqual(["corpus", "details"]);
  });
});

for (const [label, pgvector] of [["with pgvector", true], ["without pgvector", false]] as const) {
  describe(`PostgresDocChunkStore for the files corpus, ${label}`, () => {
    it("keeps the files and the documentation apart, each searching only its own", async () => {
      const client = await database(pgvector);
      const docs = new DocumentIndex({ store: new PostgresDocChunkStore(client), organizationId: ORG });
      const files = new DocumentIndex({ store: new PostgresDocChunkStore(client, "files"), organizationId: ORG, distinct: "document" });
      await docs.sync(DOCS);
      await files.sync(FILES());
      expect((await docs.search("employee handbook")).map((h) => h.documentId)).toEqual(["docs/integrations/ups.md"]);
      expect((await files.search("employee handbook"))[0]!.documentId).toBe("files/google_workspace/gdrive:file:a");
      expect((await files.search("employee handbook")).some((h) => h.documentId.startsWith("docs/"))).toBe(false);
      // A sync of one corpus never drops the other's documents.
      expect(await docs.sync(DOCS)).toMatchObject({ unchanged: 1, removed: 0 });
      expect(await files.sync([])).toMatchObject({ removed: 2 });
      expect((await docs.search("employee handbook")).map((h) => h.documentId)).toEqual(["docs/integrations/ups.md"]);
      expect(await new PostgresDocChunkStore(client).documents(ORG)).toHaveLength(1);
    });

    it("stores each file's details and returns them with its passages", async () => {
      const client = await database(pgvector);
      const store = new PostgresDocChunkStore(client, "files");
      await new DocumentIndex({ store, organizationId: ORG }).sync(FILES());
      expect((await store.documents(ORG)).map((d) => d.details)).toEqual(FILES().map((d) => d.details));
      const [hit] = await new DocumentIndex({ store, organizationId: ORG }).search("employee handbook", 1);
      expect(fileHit(hit!)).toMatchObject({ system: "google_workspace", fileId: "gdrive:file:a", kind: "document", folder: "HR", link: "https://drive.google.com/open?id=a", modifiedAt: T1 });
      // A document with no details reads back with none.
      await store.save(ORG, { id: "files/bare", title: "Bare", version: "v", source: "dropbox" }, [], AT);
      expect((await store.documents(ORG)).find((d) => d.id === "files/bare")).toEqual({ id: "files/bare", title: "Bare", version: "v", source: "dropbox" });
    });

    it("survives a restart: a new store over the same database searches straight away and embeds nothing again", async () => {
      const client = await database(pgvector);
      await new DocumentIndex({ store: new PostgresDocChunkStore(client, "files"), organizationId: ORG }).sync(FILES());
      const after = new DocumentIndex({ store: new PostgresDocChunkStore(client, "files"), organizationId: ORG });
      expect((await after.search("gold price"))[0]?.title).toBe("Gold price list");
      expect(await after.sync(FILES())).toMatchObject({ unchanged: 2, embedded: 0 });
    });

    it("keeps one organization's files from another's", async () => {
      const client = await database(pgvector);
      const store = new PostgresDocChunkStore(client, "files");
      await new DocumentIndex({ store, organizationId: ORG }).sync(FILES());
      expect(await new DocumentIndex({ store, organizationId: OTHER }).search("employee handbook")).toEqual([]);
      expect(await store.documents(OTHER)).toEqual([]);
      expect(await new DocumentIndex({ store, organizationId: OTHER }).sync([])).toMatchObject({ removed: 0 });
      expect(await store.documents(ORG)).toHaveLength(2);
    });
  });
}

describe("PostgresDocChunkStore corpus", () => {
  it("turns down a corpus it doesn't know", async () => {
    const client = await database(false);
    expect(() => new PostgresDocChunkStore(client, "mail" as "docs")).toThrow("corpus must be one of docs, files");
    expect(new PostgresDocChunkStore(client).corpus).toBe("docs");
  });

  it("never writes over, or removes, a document of the other corpus with the same id", async () => {
    const client = await database(false);
    const docs = new PostgresDocChunkStore(client);
    const files = new PostgresDocChunkStore(client, "files");
    await new DocumentIndex({ store: docs, organizationId: ORG }).sync(DOCS);
    await expect(new DocumentIndex({ store: files, organizationId: ORG }).sync(DOCS)).rejects.toThrow("document docs/integrations/ups.md belongs to another corpus");
    await files.remove(ORG, DOCS[0]!.id, AT);
    expect(await docs.documents(ORG)).toHaveLength(1);
    expect(await docs.chunks(ORG, DOCS[0]!.id)).not.toEqual([]);
    expect(await files.chunks(ORG, DOCS[0]!.id)).toEqual([]);
    // Once the documentation drops it, the id is free for the files.
    await new DocumentIndex({ store: docs, organizationId: ORG }).sync([]);
    await new DocumentIndex({ store: files, organizationId: ORG }).sync(DOCS);
    expect((await files.documents(ORG)).map((d) => d.id)).toEqual([DOCS[0]!.id]);
    expect(await docs.documents(ORG)).toEqual([]);
  });

  it("finds the nearest files through the files corpus's HNSW index", async () => {
    const client = await database(true);
    const store = new PostgresDocChunkStore(client, "files");
    const many = Array.from({ length: 60 }, (_, i) => driveFile(`f${i}`, `Ring sizing note item${i}`, "document"));
    await new DocumentIndex({ store, organizationId: ORG }).sync(fileDocuments(many).documents);
    await client.query(
      `insert into doc_chunks (organization_id, document_id, ordinal, heading, body, content_hash, embedder, dimensions, embedding, embedded_at, corpus)
       select organization_id, document_id, ordinal + g * 100, heading, body, content_hash, embedder, dimensions, embedding, embedded_at, corpus
         from doc_chunks cross join generate_series(1, 40) g`,
    );
    await client.query("analyze doc_chunks");
    const seen: { text: string; params: unknown[] }[] = [];
    const watching: SqlClient = { query: (text, params) => (seen.push({ text, params: params ?? [] }), client.query(text, params)) };
    await new DocumentIndex({ store: new PostgresDocChunkStore(watching, "files"), organizationId: ORG }).search("ring sizing");
    const search = seen.find((q) => q.text.includes("<=>"))!;
    await client.query("set enable_seqscan = off; set enable_bitmapscan = off");
    const { rows } = await client.query<{ "QUERY PLAN": string }>(`explain ${search.text}`, search.params);
    const plan = rows.map((r) => r["QUERY PLAN"]).join("\n");
    expect(plan, plan).toContain("Index Scan using doc_chunks_files_local_hash_hnsw on doc_chunks");
    await client.query("reset enable_seqscan; reset enable_bitmapscan");
  });
});
