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
