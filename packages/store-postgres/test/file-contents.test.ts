import { describe, expect, it } from "vitest";
import type { StoredFileContent } from "@karatos/core";
import { PostgresFileContentStore } from "../src/index.js";
import { freshDatabase } from "./helpers.js";

/** The text file search's content fetch read, kept per organization so an unchanged file isn't read again after a restart. */

const ORG = "example-jewelers";
const OTHER = "other-jewelers";
const AT = "2026-11-30T12:00:00.000Z";
const row = (documentId: string, extra: Partial<StoredFileContent> = {}): StoredFileContent => ({
  documentId,
  source: "dropbox",
  version: "hash:abc",
  status: "ok",
  text: "Consignment terms: ninety days",
  truncated: false,
  attempts: 0,
  bytes: 30,
  fetchedAt: AT,
  ...extra,
});

async function database() {
  const { client } = await freshDatabase({ pgvector: false });
  await client.query("insert into organizations (id, name) values ($1, 'Example Jewelers'), ($2, 'Other Jewelers')", [ORG, OTHER]);
  return client;
}

describe("PostgresFileContentStore", () => {
  it("saves, replaces, lists in order and removes one organization's text", async () => {
    const client = await database();
    const store = new PostgresFileContentStore(client);
    await store.save(ORG, row("files/dropbox/dropbox:file:b", { status: "failed", text: "", attempts: 2, bytes: 0 }));
    await store.save(ORG, row("files/dropbox/dropbox:file:a"));
    await store.save(ORG, row("files/notion/notion:page:p", { source: "notion", status: "too_large", text: "", version: "time:x", truncated: true, bytes: 5_000_000_000 }));
    await store.save(OTHER, row("files/dropbox/dropbox:file:a", { text: "theirs" }));
    await store.save(ORG, row("files/dropbox/dropbox:file:a", { version: "hash:def", text: "Consignment terms: sixty days", truncated: true }));
    expect(await store.list(ORG)).toEqual([
      row("files/dropbox/dropbox:file:a", { version: "hash:def", text: "Consignment terms: sixty days", truncated: true }),
      row("files/dropbox/dropbox:file:b", { status: "failed", text: "", attempts: 2, bytes: 0 }),
      row("files/notion/notion:page:p", { source: "notion", status: "too_large", text: "", version: "time:x", truncated: true, bytes: 5_000_000_000 }),
    ]);
    await store.remove(ORG, ["files/dropbox/dropbox:file:a", "files/dropbox/dropbox:file:b"]);
    await store.remove(ORG, []);
    expect((await store.list(ORG)).map((r) => r.documentId)).toEqual(["files/notion/notion:page:p"]);
    expect((await store.list(OTHER)).map((r) => r.text)).toEqual(["theirs"]);
  });

  it("keeps a page's child pages, and a child page's parent, title and last check", async () => {
    const client = await database();
    const store = new PostgresFileContentStore(client);
    const children = [
      { ref: "notion:page:c", title: "Ring sizing", version: "time:2026-11-01T10:00:00.000Z" },
      { ref: "notion:page:d", title: "" },
      // A row of an inline database, with that database's title.
      { ref: "notion:page:r", title: "Tanzanite melee", version: "time:2026-11-02T10:00:00.000Z", kind: "row" as const, database: "Bench stock" },
    ];
    await store.save(ORG, row("files/notion/notion:page:p", { source: "notion", version: "time:a", children }));
    await store.save(ORG, row("files/notion/notion:page:c", { source: "notion", version: "time:b", parent: "files/notion/notion:page:p", title: "Ring sizing", checkedAt: AT }));
    expect(await store.list(ORG)).toEqual([
      row("files/notion/notion:page:c", { source: "notion", version: "time:b", parent: "files/notion/notion:page:p", title: "Ring sizing", checkedAt: AT }),
      row("files/notion/notion:page:p", { source: "notion", version: "time:a", children }),
    ]);
    // Saved again without them, they are cleared.
    await store.save(ORG, row("files/notion/notion:page:p", { source: "notion", version: "time:a" }));
    expect((await store.list(ORG)).find((r) => r.documentId.endsWith(":p"))).toEqual(row("files/notion/notion:page:p", { source: "notion", version: "time:a" }));
    // A list in any other shape reads as its well-formed entries; one that isn't a list, as none.
    await client.query(`update file_contents set children = '[{"ref": "notion:page:e", "title": "E", "version": 3}, {"ref": 1}, 5]'::jsonb where document_id like '%:p'`);
    expect((await store.list(ORG)).find((r) => r.documentId.endsWith(":p"))!.children).toEqual([{ ref: "notion:page:e", title: "E" }]);
    // A kind other than row, and a database title on anything but a row or not text, are left out.
    await client.query(`update file_contents set children = '[{"ref": "a", "title": "", "kind": "table", "database": "X"}, {"ref": "b", "title": "", "kind": "row", "database": 4}]'::jsonb where document_id like '%:p'`);
    expect((await store.list(ORG)).find((r) => r.documentId.endsWith(":p"))!.children).toEqual([{ ref: "a", title: "" }, { ref: "b", title: "", kind: "row" }]);
    await expect(client.query(`update file_contents set children = '{"ref": "x"}'::jsonb where document_id like '%:p'`)).rejects.toThrow(/children_check/);
    await expect(store.save(ORG, row("x", { title: "t".repeat(2001) }))).rejects.toThrow(/title_check/);
    await expect(store.save(ORG, row("x", { parent: "" }))).rejects.toThrow(/parent_document_id_check/);
    await expect(store.save(ORG, row("x", { children: Array.from({ length: 1001 }, (_, i) => ({ ref: `notion:page:${i}`, title: "" })) }))).rejects.toThrow(/children_check/);
  });

  it("turns down a source that can't read content, a status it doesn't know, and an unknown organization", async () => {
    const client = await database();
    const store = new PostgresFileContentStore(client);
    await expect(store.save(ORG, row("x", { source: "google_workspace" as "dropbox" }))).rejects.toThrow(/source_check/);
    await expect(store.save(ORG, row("x", { status: "maybe" as "ok" }))).rejects.toThrow(/status_check/);
    await expect(store.save("nobody", row("x"))).rejects.toThrow(/foreign key/);
    await expect(store.save(ORG, row("x", { attempts: -1 }))).rejects.toThrow(/attempts_check/);
  });

  it("turns on row-level security and keeps tenants apart", async () => {
    const client = await database();
    const { rows } = await client.query<{ relrowsecurity: boolean; policies: number }>(
      `select relrowsecurity, (select count(*)::int from pg_policies where tablename = 'file_contents') as policies from pg_class where relname = 'file_contents'`,
    );
    expect(rows).toEqual([{ relrowsecurity: true, policies: 1 }]);
    const store = new PostgresFileContentStore(client);
    await store.save(ORG, row("ours"));
    await store.save(OTHER, row("theirs"));
    await client.query(`
      create role content_user;
      grant select, insert, update, delete on all tables in schema public to content_user;
      set role content_user;
      select set_config('request.jwt.claims', '{"organization_id": "${ORG}"}', false);
    `);
    expect((await client.query<{ document_id: string }>("select document_id from file_contents")).rows).toEqual([{ document_id: "ours" }]);
    expect(await store.list(OTHER)).toEqual([]);
    await expect(store.save(OTHER, row("sneaky"))).rejects.toThrow(/row-level security/);
  });
});
