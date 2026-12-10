import { afterEach, describe, expect, it } from "vitest";
import { InMemoryWriteAuditLog, READ_ONLY, WriteGate, WritesDisabledError, runSync, type Connector, type SourceBatch } from "@karatos/core";
import { RETAIL_DEPARTMENTS, combineDepartments } from "@karatos/retail";
import { TEST_ORG, assertSynthetic, checkConnectorSync, testPipeline } from "@karatos/connector-testkit";
import {
  ExportNotReadError,
  GENERIC_POS_PROFILE,
  SFTP_DEFAULT_MAX_FILE_BYTES,
  SFTP_DEFAULT_MAX_RUN_BYTES,
  SFTP_DEFAULT_PATTERN,
  SFTP_EXPORTS_WRITES,
  SftpConfigError,
  SftpError,
  SftpFileTooLargeError,
  SftpHostKeyError,
  checkSftpDirectory,
  checkSftpServer,
  ediX12Connector,
  fileConnectorReader,
  hostKeyFingerprint,
  inventoryPosConnector,
  parseSftpExportsCursor,
  plainFileName,
  sftpExportsConnector,
  sftpGlob,
  sftpPrivateKey,
  ssh2Session,
  type ExportReader,
  type SftpExportsCursor,
  type SftpExportsOptions,
  type SftpServerSettings,
  type SftpSession,
} from "../src/index.js";
import { keyPair, startSftpStub, type SftpStub, type StubFile } from "./sftp-server.js";

const SCHEMAS = combineDepartments(RETAIL_DEPARTMENTS).payloadSchemas;
const NOW = () => new Date("2026-01-10T00:00:00Z");
const T1 = Date.parse("2026-01-08T09:00:00Z") / 1000;
const T2 = T1 + 3600;
const T3 = T1 + 7200;

const ITEMS = [
  "SKU,Title,Category,Metal,Cost,Retail Price,Quantity,Received",
  "SKU-TEST-0001,Test chain,Necklaces,14K Yellow Gold,$1000.00,$2400.00,1,03/15/2025",
  "SKU-TEST-0002,Test studs,Earrings,Platinum,$800.00,$1950.00,2,03/16/2025",
].join("\n");
const SALES = [
  "Sale ID,Date,SKU,Quantity,Unit Price,Sale Total,Payment Method",
  "R-100,01/03/2026,SKU-TEST-0001,1,$2400.00,$2400.00,Visa",
  "R-101,01/04/2026,SKU-TEST-0002,1,$975.00,$975.00,Cash",
].join("\n");
const BROKEN = 'Sale ID,Date,SKU,Quantity\nR-1,01/03/2026,"SKU-TEST-0001,1\n';

const posReader = (): ExportReader => fileConnectorReader("inventory_pos", (source) => inventoryPosConnector({ source, profile: GENERIC_POS_PROFILE, now: NOW }));

const stubs: SftpStub[] = [];
afterEach(async () => {
  await Promise.all(stubs.splice(0).map((s) => s.close()));
});

const user = keyPair();
async function stub(files: Record<string, StubFile>, extra: { dropOnRead?: number; hostKey?: string } = {}) {
  const s = await startSftpStub({ files, publicKey: user.public, password: "pw-for-tests-only", ...(extra.dropOnRead !== undefined ? { dropOnRead: extra.dropOnRead } : {}) }, extra.hostKey);
  stubs.push(s);
  return s;
}

const settingsFor = (s: SftpStub, over: Partial<SftpServerSettings> = {}): SftpServerSettings => ({
  host: "127.0.0.1",
  port: s.port,
  username: "exports",
  hostKeySha256: s.hostKeyFingerprint,
  privateKey: user.private,
  ...over,
});

function connector(s: SftpStub, over: Partial<SftpExportsOptions> = {}): Connector {
  return sftpExportsConnector({
    connect: () => ssh2Session(settingsFor(s), { readyTimeoutMs: 5000 }),
    server: `exports@127.0.0.1:${s.port}`,
    directory: "/exports",
    reader: posReader(),
    now: NOW,
    ...over,
  });
}

const sync = (c: Connector, p: ReturnType<typeof testPipeline>, mode: "historical" | "incremental" = "historical", attempts = 3) =>
  runSync({ connector: c, mode, pipeline: p.pipeline, memory: p.memory, organizationId: TEST_ORG, attempts, sleep: async () => {} });

const opened = (s: SftpStub) => s.requests.filter((r) => r.startsWith("OPEN r ")).map((r) => r.slice("OPEN r /exports/".length));

async function collect(iterable: AsyncIterable<SourceBatch>): Promise<SourceBatch[]> {
  const out: SourceBatch[] = [];
  for await (const batch of iterable) out.push(batch);
  return out;
}

describe("SFTP export settings", () => {
  const base: SftpServerSettings = { host: "sftp.example.test", username: "exports", hostKeySha256: `SHA256:${"A".repeat(43)}`, password: "x" };

  it("takes a host, port, user, pinned fingerprint and one way to sign in", () => {
    expect(checkSftpServer(base)).toEqual({ host: "sftp.example.test", port: 22, username: "exports", hostKeySha256: base.hostKeySha256, password: "x" });
    expect(checkSftpServer({ ...base, host: " 10.0.0.5 ", port: 2222 })).toMatchObject({ host: "10.0.0.5", port: 2222 });
    // A key wins over a password, and its passphrase goes with it.
    const withKey = checkSftpServer({ ...base, privateKey: user.private, passphrase: "pp" });
    expect(withKey).toMatchObject({ privateKey: user.private.trim(), passphrase: "pp" });
    expect(withKey).not.toHaveProperty("password");
    expect(checkSftpServer({ ...base, passphrase: "pp" })).not.toHaveProperty("passphrase");
    expect(checkSftpServer({ ...base, privateKey: user.private, passphrase: "" })).not.toHaveProperty("passphrase");
  });

  it("names the setting that is wrong and never repeats a value", () => {
    const bad: [Partial<SftpServerSettings>, string][] = [
      [{ host: "sftp://sftp.example.test" }, "SFTP_EXPORTS_HOST"],
      [{ host: "sftp.example.test:22" }, "SFTP_EXPORTS_HOST"],
      [{ host: "" }, "SFTP_EXPORTS_HOST"],
      [{ host: "-bad.example.test" }, "SFTP_EXPORTS_HOST"],
      [{ port: 0 }, "SFTP_EXPORTS_PORT"],
      [{ port: 65536 }, "SFTP_EXPORTS_PORT"],
      [{ port: 22.5 }, "SFTP_EXPORTS_PORT"],
      [{ username: "a b" }, "SFTP_EXPORTS_USERNAME"],
      [{ username: "" }, "SFTP_EXPORTS_USERNAME"],
      [{ hostKeySha256: "AA:BB:CC" }, "SFTP_EXPORTS_HOST_KEY_SHA256"],
      [{ hostKeySha256: `SHA256:${"A".repeat(42)}` }, "SFTP_EXPORTS_HOST_KEY_SHA256"],
      [{ hostKeySha256: `SHA256:${"A".repeat(43)}=` }, "SFTP_EXPORTS_HOST_KEY_SHA256"],
      [{ hostKeySha256: `MD5:${"A".repeat(43)}` }, "SFTP_EXPORTS_HOST_KEY_SHA256"],
      [{ password: "" }, "SFTP_EXPORTS_PRIVATE_KEY (preferred) or SFTP_EXPORTS_PASSWORD"],
      [{ password: "", privateKey: "  " }, "SFTP_EXPORTS_PASSWORD"],
      [{ privateKey: "hunter2-not-a-key" }, "SFTP_EXPORTS_PRIVATE_KEY is not a private key"],
    ];
    for (const [over, message] of bad) {
      const run = () => checkSftpServer({ ...base, ...over });
      expect(run).toThrow(SftpConfigError);
      expect(run).toThrow(message);
      try {
        run();
      } catch (error) {
        expect((error as Error).message).not.toContain("hunter2");
      }
    }
  });

  it("reads a private key as PEM or as base64 on one line", () => {
    expect(sftpPrivateKey(`\n${user.private}\n`)).toBe(user.private.trim());
    expect(sftpPrivateKey(Buffer.from(user.private).toString("base64"))).toBe(user.private.trim());
    expect(() => sftpPrivateKey(Buffer.from("not a key at all, just text that is long enough to look like base64 ".repeat(3)).toString("base64"))).toThrow(SftpConfigError);
    expect(() => sftpPrivateKey("short")).toThrow("SFTP_EXPORTS_PRIVATE_KEY");
  });

  it("takes a full folder path without . or .. parts", () => {
    expect(checkSftpDirectory(" /exports/ ")).toBe("/exports");
    expect(checkSftpDirectory("/")).toBe("/");
    expect(checkSftpDirectory("/a/b")).toBe("/a/b");
    expect(checkSftpDirectory("/a///")).toBe("/a");
    expect(checkSftpDirectory("///")).toBe("/");
    expect(checkSftpDirectory(`/x${"/".repeat(1000)}`)).toBe("/x");
    for (const bad of ["exports", "/a/../b", "/a/./b", "/a\nb", "/a\\b", `/${"a".repeat(1024)}`, ""]) {
      expect(() => checkSftpDirectory(bad)).toThrow("SFTP_EXPORTS_DIR");
    }
  });

  it("matches whole names with * and ?, case sensitive", () => {
    const csv = sftpGlob("*.csv");
    expect(csv("sales.csv")).toBe(true);
    expect(csv("sales.CSV")).toBe(false);
    expect(csv("sales.csv.part")).toBe(false);
    expect(csv("xsales.csv")).toBe(true);
    const dated = sftpGlob("sales_????.csv");
    expect(dated("sales_2026.csv")).toBe(true);
    expect(dated("sales_26.csv")).toBe(false);
    expect(dated("Sales_2026.csv")).toBe(false);
    // Regex characters are literal.
    expect(sftpGlob("a+b(1).csv")("a+b(1).csv")).toBe(true);
    expect(sftpGlob("a+b(1).csv")("aab1.csv")).toBe(false);
    expect(sftpGlob("a.csv")("abcsv")).toBe(false);
    expect(sftpGlob("*")("line\nbreak")).toBe(true);
    for (const bad of ["", " ", "dir/*.csv", "a\\b", "a\nb", "x".repeat(201)]) expect(() => sftpGlob(bad)).toThrow("SFTP_EXPORTS_PATTERN");
    expect(sftpGlob("x".repeat(200))("x".repeat(200))).toBe(true);
  });

  it("only joins plain names to the folder", () => {
    expect(plainFileName("sales.csv")).toBe(true);
    for (const bad of ["", ".hidden", "a/b", "a\\b", "a\x00b", "a\x7fb", "x".repeat(256)]) expect(plainFileName(bad)).toBe(false);
    expect(plainFileName("x".repeat(255))).toBe(true);
  });
});

describe("the SFTP session", () => {
  it("prints the host key fingerprint the way OpenSSH does", () => {
    expect(hostKeyFingerprint(new Uint8Array([1, 2, 3]))).toBe("SHA256:A5BYxvLAy0ksUzsKTRTvd8wPeKvMztUofYShogEc+4E");
  });

  it("lists regular files and folders only and downloads one, signed in with a key", async () => {
    const s = await stub({
      "items.csv": { data: ITEMS, mtime: T1 },
      ".hidden.csv": { data: "x", mtime: T1 },
      archive: { data: "", mtime: T1, kind: "dir" },
      "link.csv": { data: "", mtime: T1, kind: "link" },
    });
    const session = await ssh2Session(settingsFor(s));
    expect(await session.list("/exports")).toEqual([
      { name: "items.csv", size: Buffer.byteLength(ITEMS), modifiedAt: "2026-01-08T09:00:00.000Z" },
      { name: "archive", size: 0, modifiedAt: "2026-01-08T09:00:00.000Z", folder: true },
    ]);
    expect(new TextDecoder().decode(await session.read("/exports/", "items.csv", 1_000_000))).toBe(ITEMS);
    await expect(session.read("/exports", "../etc/passwd", 10)).rejects.toThrow("not a plain file name");
    await expect(session.read("/exports", "missing.csv", 10)).rejects.toBeInstanceOf(SftpError);
    await expect(session.list("/nowhere")).rejects.toThrow(/^SFTP: /);
    session.close();
    expect(s.authAttempts.map((a) => a.method)).toContain("publickey");
    expect(s.writes).toEqual([]);
  });

  it("reads big files in pieces, and stops just past the cap", async () => {
    const big = "y".repeat(200_000);
    const s = await stub({ "big.csv": { data: big, mtime: T1 } });
    const session = await ssh2Session(settingsFor(s));
    expect((await session.read("/exports", "big.csv", 200_000)).length).toBe(200_000);
    const reads = s.requests.length;
    const error = await session.read("/exports", "big.csv", 70_000).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SftpFileTooLargeError);
    expect(error).toMatchObject({ file: "big.csv", maxBytes: 70_000 });
    expect(s.requests.length).toBe(reads + 1);
    session.close();
  });

  it("signs in with a password when there is no key", async () => {
    const s = await stub({ "items.csv": { data: ITEMS, mtime: T1 } });
    const { privateKey: _, ...noKey } = settingsFor(s);
    const session = await ssh2Session({ ...noKey, password: "pw-for-tests-only" });
    expect(await session.list("/exports")).toHaveLength(1);
    session.close();
    expect(s.authAttempts.map((a) => a.method)).toContain("password");
  });

  it("rejects a wrong password without repeating it", async () => {
    const s = await stub({});
    const { privateKey: _, ...noKey } = settingsFor(s);
    const error = await ssh2Session({ ...noKey, password: "wrong-pw-for-tests" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SftpError);
    expect((error as Error).message).toMatch(/^SFTP: /);
    expect((error as Error).message).not.toContain("wrong-pw-for-tests");
  });

  it("turns down a server whose host key isn't the pinned one, before sending any credential", async () => {
    const s = await stub({ "items.csv": { data: ITEMS, mtime: T1 } });
    const other = keyPair();
    const error = await ssh2Session(settingsFor(s, { hostKeySha256: hostKeyFingerprintOf(other.public) })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SftpHostKeyError);
    expect((error as SftpHostKeyError).presented).toBe(s.hostKeyFingerprint);
    expect((error as Error).message).toContain(s.hostKeyFingerprint);
    expect((error as Error).message).toContain("SFTP_EXPORTS_HOST_KEY_SHA256");
    expect((error as Error).message).not.toContain("BEGIN");
    expect(s.authAttempts).toEqual([]);
    // Fingerprints are base64: case matters.
    const swapped = s.hostKeyFingerprint.replace(/^SHA256:/, "").replace(/[a-zA-Z]/g, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
    expect(swapped).not.toBe(s.hostKeyFingerprint.slice(7));
    await expect(ssh2Session(settingsFor(s, { hostKeySha256: `SHA256:${swapped}` }))).rejects.toBeInstanceOf(SftpHostKeyError);
  });

  it("reports a server that can't be reached as an SFTP error", async () => {
    const s = await stub({});
    const port = s.port;
    await s.close();
    stubs.length = 0;
    const error = await ssh2Session({ ...settingsFor(s), port }, { readyTimeoutMs: 2000 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SftpError);
    expect((error as Error).message).toMatch(/^SFTP: .*(ECONN[A-Z]+).* \(\1\)$/);
  });

  it("turns a client that throws while connecting into an SFTP error", async () => {
    const s = await stub({});
    const error = await ssh2Session({ ...settingsFor(s), privateKey: [["-----BEGIN OPENSSH", "KEY-----"].join(" PRIVATE "), "not really", ["-----END OPENSSH", "KEY-----"].join(" PRIVATE ")].join("\n") }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SftpError);
    expect((error as Error).message).not.toContain("not really");
  });

  it("fails a request when the connection drops under it", async () => {
    const s = await stub({ "items.csv": { data: ITEMS, mtime: T1 } }, { dropOnRead: 1 });
    const session = await ssh2Session(settingsFor(s));
    await expect(session.read("/exports", "items.csv", 1_000_000)).rejects.toBeInstanceOf(SftpError);
    // Later requests fail at once.
    await expect(session.list("/exports")).rejects.toBeInstanceOf(SftpError);
  });
});

function hostKeyFingerprintOf(publicKey: string) {
  const blob = Buffer.from(publicKey.trim().split(/\s+/)[1]!, "base64");
  return hostKeyFingerprint(blob);
}

describe("the SFTP exports connector", () => {
  it("runs every runSync scenario over a real SFTP session", async () => {
    const s = await stub({
      "items.csv": { data: ITEMS, mtime: T1 },
      "sales.csv": { data: SALES, mtime: T2 },
      "readme.txt": { data: "not matched", mtime: T1 },
    });
    const result = await checkConnectorSync({ makeConnector: () => connector(s, { batchSize: 1 }), payloadSchemas: SCHEMAS, expected: { ingested: 4 } });
    expect(result.full.batches).toBeGreaterThan(2);
    expect(opened(s)).not.toContain("readme.txt");
    expect(s.writes).toEqual([]);
  });

  it("reads every matching file once, oldest first, and skips them unchanged without downloading", async () => {
    const s = await stub({
      "sales.csv": { data: SALES, mtime: T2 },
      "items.csv": { data: ITEMS, mtime: T1 },
    });
    const p = testPipeline([], SCHEMAS);
    const first = await sync(connector(s), p);
    expect(first).toMatchObject({ ingested: 4, duplicates: 0, deadLettered: 0 });
    expect(opened(s)).toEqual(["items.csv", "sales.csv"]);
    assertSynthetic(p.memory.events);
    expect(new Set(p.memory.events.map((e) => e.source))).toEqual(new Set(["sftp_exports"]));
    const cursor = parseSftpExportsCursor(first.cursor)!;
    expect(cursor.current).toBeNull();
    expect(Object.keys(cursor.seen).sort()).toEqual(["items.csv", "sales.csv"]);
    expect(cursor.seen["items.csv"]).toEqual({ size: Buffer.byteLength(ITEMS), modifiedAt: "2026-01-08T09:00:00.000Z", sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });

    const again = await sync(connector(s), p, "historical");
    expect(again).toMatchObject({ ingested: 0, duplicates: 0, batches: 0 });
    expect(opened(s)).toEqual(["items.csv", "sales.csv"]);
    expect(s.connections).toBe(2);
    expect(s.writes).toEqual([]);
  });

  it("downloads a touched file but stores nothing when its content is the same", async () => {
    const files: Record<string, StubFile> = { "items.csv": { data: ITEMS, mtime: T1 } };
    const s = await stub(files);
    const p = testPipeline([], SCHEMAS);
    await sync(connector(s), p);
    files["items.csv"] = { data: ITEMS, mtime: T3 };
    const touched = await sync(connector(s), p);
    expect(touched).toMatchObject({ ingested: 0, duplicates: 0, batches: 1 });
    expect(opened(s)).toEqual(["items.csv", "items.csv"]);
    expect(parseSftpExportsCursor(touched.cursor)!.seen["items.csv"]!.modifiedAt).toBe("2026-01-08T11:00:00.000Z");
    // Now it is known at its new time: no download.
    await sync(connector(s), p);
    expect(opened(s)).toHaveLength(2);
  });

  it("reads a changed file again, its unchanged rows as duplicates", async () => {
    const files: Record<string, StubFile> = { "sales.csv": { data: SALES, mtime: T1 } };
    const s = await stub(files);
    const p = testPipeline([], SCHEMAS);
    await sync(connector(s), p);
    // A new row: its size changed, so it is downloaded and its content compared.
    files["sales.csv"] = { data: `${SALES}\nR-102,01/05/2026,SKU-TEST-0001,1,$10.00,$10.00,Cash`, mtime: T1 };
    const changed = await sync(connector(s), p);
    expect(changed).toMatchObject({ ingested: 1, duplicates: 2 });
  });

  it("dead-letters a file it can't parse with its name and the reason only, once per version", async () => {
    const files: Record<string, StubFile> = { "sales-broken.csv": { data: BROKEN, mtime: T1 }, "items.csv": { data: ITEMS, mtime: T2 } };
    const s = await stub(files);
    const p = testPipeline([], SCHEMAS);
    const report = await sync(connector(s), p);
    expect(report).toMatchObject({ ingested: 2, deadLettered: 1 });
    const dead = p.memory.deadLetters[0]!;
    expect(dead.source).toBe("sftp_exports");
    const raw = dead.raw as { type: string; payload: Record<string, unknown> };
    expect(raw.type).toBe("sftp_exports.file_not_read");
    expect(Object.keys(raw.payload).sort()).toEqual(["file", "reason"]);
    expect(raw.payload.file).toBe("sales-broken.csv");
    expect(raw.payload.reason).toMatch(/^PosFileError: sales-broken.csv: /);
    expect(JSON.stringify(dead)).not.toContain("SKU-TEST-0001");
    // Not tried again until it changes.
    expect(await sync(connector(s), p)).toMatchObject({ deadLettered: 0, batches: 0 });
    files["sales-broken.csv"] = { data: SALES, mtime: T3 };
    expect(await sync(connector(s), p)).toMatchObject({ ingested: 2, deadLettered: 0 });
  });

  it("dead-letters a matching file the reader doesn't take", async () => {
    const s = await stub({ "notes.csv": { data: "a,b\n1,2", mtime: T1 } });
    const p = testPipeline([], SCHEMAS);
    expect(await sync(connector(s), p)).toMatchObject({ ingested: 0, deadLettered: 1 });
    expect((p.memory.deadLetters[0]!.raw as { payload: unknown }).payload).toEqual({ file: "notes.csv", reason: "ExportNotReadError: the inventory_pos reader doesn't read files named like this" });
  });

  it("dead-letters a file over the per-file cap without downloading it", async () => {
    // A file exactly at the cap is read.
    const s = await stub({ "items.csv": { data: ITEMS, mtime: T1 }, "sales.csv": { data: SALES.padEnd(Buffer.byteLength(ITEMS) - 1, "\n"), mtime: T2 } });
    const p = testPipeline([], SCHEMAS);
    const cap = Buffer.byteLength(ITEMS) - 1;
    const report = await sync(connector(s, { maxFileBytes: cap }), p);
    expect(report).toMatchObject({ ingested: 2, deadLettered: 1 });
    expect(opened(s)).toEqual(["sales.csv"]);
    expect((p.memory.deadLetters[0]!.raw as { payload: unknown }).payload).toEqual({ file: "items.csv", reason: `over the size cap of ${cap} bytes per file (SFTP_EXPORTS_MAX_FILE_MB)` });
    expect(parseSftpExportsCursor(report.cursor)!.seen["items.csv"]!.sha256).toBeNull();
    expect(await sync(connector(s, { maxFileBytes: cap }), p)).toMatchObject({ batches: 0 });
  });

  it("dead-letters a file that grew past the cap after it was listed", async () => {
    const p = testPipeline([], SCHEMAS);
    const session: SftpSession = {
      list: async () => [{ name: "sales.csv", size: 10, modifiedAt: "2026-01-08T09:00:00.000Z" }],
      read: async (_dir, name, max) => Promise.reject(new SftpFileTooLargeError(name, max)),
      close: () => undefined,
    };
    const c = sftpExportsConnector({ connect: async () => session, server: "x", directory: "/exports", reader: posReader(), maxFileBytes: 20 });
    expect(await sync(c, p)).toMatchObject({ deadLettered: 1 });
    expect((p.memory.deadLetters[0]!.raw as { payload: { reason: string } }).payload.reason).toBe("over the size cap of 20 bytes per file (SFTP_EXPORTS_MAX_FILE_MB)");
  });

  it("stops downloading at the per-run cap and goes on next run", async () => {
    const s = await stub({ "items.csv": { data: ITEMS, mtime: T1 }, "sales.csv": { data: SALES, mtime: T2 } });
    const p = testPipeline([], SCHEMAS);
    // The first file is read even when it alone is over the run cap.
    const capped = (): Connector => connector(s, { maxRunBytes: Buffer.byteLength(ITEMS) + Buffer.byteLength(SALES) - 1 });
    expect(await sync(capped(), p)).toMatchObject({ ingested: 2 });
    expect(opened(s)).toEqual(["items.csv"]);
    expect(await sync(capped(), p)).toMatchObject({ ingested: 2 });
    expect(opened(s)).toEqual(["items.csv", "sales.csv"]);
    // Exactly at the cap, both are read in one run.
    const s2 = await stub({ "items.csv": { data: ITEMS, mtime: T1 }, "sales.csv": { data: SALES, mtime: T2 } });
    expect(await sync(connector(s2, { maxRunBytes: Buffer.byteLength(ITEMS) + Buffer.byteLength(SALES) }), testPipeline([], SCHEMAS))).toMatchObject({ ingested: 4 });
    const tiny = await stub({ "items.csv": { data: ITEMS, mtime: T1 } });
    expect(await sync(connector(tiny, { maxRunBytes: 1 }), testPipeline([], SCHEMAS))).toMatchObject({ ingested: 2 });
  });

  it("retries when the connection drops mid-download and resumes without duplicates", async () => {
    const s = await stub({ "items.csv": { data: ITEMS, mtime: T1 }, "sales.csv": { data: SALES, mtime: T2 } }, { dropOnRead: 3 });
    const p = testPipeline([], SCHEMAS);
    const report = await sync(connector(s), p);
    expect(report).toMatchObject({ ingested: 4, duplicates: 0, deadLettered: 0 });
    expect(s.connections).toBe(2);
    expect(opened(s)).toEqual(["items.csv", "sales.csv", "sales.csv"]);
  });

  it("gives up after runSync's attempts when the server stays away", async () => {
    let tries = 0;
    const c = sftpExportsConnector({
      connect: async () => {
        tries++;
        throw new SftpError("SFTP: connect ECONNRESET 127.0.0.1:22 (ECONNRESET)");
      },
      server: "x",
      directory: "/exports",
      reader: posReader(),
    });
    await expect(sync(c, testPipeline([], SCHEMAS))).rejects.toThrow("ECONNRESET");
    expect(tries).toBe(3);
  });

  it("resumes a file part way through from its checkpoint, unless it changed", async () => {
    const files: Record<string, StubFile> = { "sales.csv": { data: SALES, mtime: T1 } };
    const s = await stub(files);
    const batches = await collect(connector(s, { batchSize: 1 }).historicalImport({ organizationId: TEST_ORG, cursor: null }));
    expect(batches.map((b) => b.events.length)).toEqual([1, 1]);
    const mid = parseSftpExportsCursor(batches[0]!.cursor)!;
    expect(mid.current).toMatchObject({ name: "sales.csv", next: 1 });
    expect(mid.seen).toEqual({});
    const rest = await collect(connector(s, { batchSize: 1 }).historicalImport({ organizationId: TEST_ORG, cursor: batches[0]!.cursor }));
    expect(rest.map((b) => b.events)).toEqual(batches.slice(1).map((b) => b.events));
    // A checkpoint past the end yields an empty last batch.
    const past = JSON.stringify({ ...mid, current: { ...mid.current!, next: 99 } });
    expect((await collect(connector(s).historicalImport({ organizationId: TEST_ORG, cursor: past }))).map((b) => b.events.length)).toEqual([0]);
    // Changed since: read from the top.
    files["sales.csv"] = { data: SALES.replace("Visa", "Amex"), mtime: T1 };
    const fresh = await collect(connector(s, { batchSize: 1 }).historicalImport({ organizationId: TEST_ORG, cursor: batches[0]!.cursor }));
    expect(fresh).toHaveLength(2);
  });

  it("starts over when the server, folder, pattern or reader changes, and forgets files gone from the server", async () => {
    const files: Record<string, StubFile> = { "items.csv": { data: ITEMS, mtime: T1 }, "sales.csv": { data: SALES, mtime: T2 } };
    const s = await stub(files);
    const first = await collect(connector(s).historicalImport({ organizationId: TEST_ORG, cursor: null }));
    const cursor = first.at(-1)!.cursor;
    const target = parseSftpExportsCursor(cursor)!.target;
    for (const over of [{ server: "other" }, { pattern: "*.c?v" }, { reader: { ...posReader(), id: "rfid_counts" } }] as Partial<SftpExportsOptions>[]) {
      const again = await collect(connector(s, over).historicalImport({ organizationId: TEST_ORG, cursor }));
      expect(again.flatMap((b) => b.events)).toHaveLength(4);
      expect(parseSftpExportsCursor(again.at(-1)!.cursor)!.target).not.toBe(target);
    }
    const other = await collect(connector(s, { directory: "/exports/" }).historicalImport({ organizationId: TEST_ORG, cursor }));
    expect(other).toEqual([]);
    delete files["items.csv"];
    files["sales.csv"] = { data: SALES, mtime: T3 };
    const after = await collect(connector(s).historicalImport({ organizationId: TEST_ORG, cursor }));
    expect(Object.keys(parseSftpExportsCursor(after.at(-1)!.cursor)!.seen)).toEqual(["sales.csv"]);
  });

  it("orders files by time, then name", async () => {
    const s = await stub({ "b-sales.csv": { data: SALES, mtime: T1 }, "a-sales.csv": { data: SALES.replace("Visa", "Amex"), mtime: T1 }, "items.csv": { data: ITEMS, mtime: T1 - 60 }, "c-sales.csv": { data: SALES, mtime: T1 - 120 } });
    await collect(connector(s).historicalImport({ organizationId: TEST_ORG, cursor: null }));
    expect(opened(s)).toEqual(["c-sales.csv", "items.csv", "a-sales.csv", "b-sales.csv"]);
  });

  it("uses *.csv and its caps unless told otherwise, and checks its numbers", () => {
    expect(SFTP_DEFAULT_PATTERN).toBe("*.csv");
    expect(SFTP_DEFAULT_MAX_FILE_BYTES).toBe(50 * 1024 * 1024);
    expect(SFTP_DEFAULT_MAX_RUN_BYTES).toBe(500 * 1024 * 1024);
    const base = { connect: async () => ({}) as SftpSession, server: "x", directory: "/exports", reader: posReader() };
    expect(() => sftpExportsConnector({ ...base, maxFileBytes: 0 })).toThrow("SFTP_EXPORTS_MAX_FILE_MB must be a positive whole number");
    expect(() => sftpExportsConnector({ ...base, maxRunBytes: 1.5 })).toThrow("SFTP_EXPORTS_MAX_RUN_MB");
    expect(() => sftpExportsConnector({ ...base, batchSize: -1 })).toThrow("batchSize");
    expect(() => sftpExportsConnector({ ...base, directory: "exports" })).toThrow("SFTP_EXPORTS_DIR");
    expect(() => sftpExportsConnector({ ...base, pattern: "a/b" })).toThrow("SFTP_EXPORTS_PATTERN");
    expect(sftpExportsConnector({ ...base, pattern: "  " }).source).toBe("sftp_exports");
  });

  it("matches only the pattern given", async () => {
    const s = await stub({ "items.csv": { data: ITEMS, mtime: T1 }, "items.txt": { data: ITEMS, mtime: T1 } });
    await collect(connector(s, { pattern: "*.txt" }).historicalImport({ organizationId: TEST_ORG, cursor: null }));
    expect(opened(s)).toEqual(["items.txt"]);
    const s2 = await stub({ "items.csv": { data: ITEMS, mtime: T1 }, "items.txt": { data: ITEMS, mtime: T1 } });
    await collect(connector(s2).historicalImport({ organizationId: TEST_ORG, cursor: null }));
    expect(opened(s2)).toEqual(["items.csv"]);
  });

  it("closes the session when the sync ends, even on failure", async () => {
    let closed = 0;
    const session: SftpSession = {
      list: async () => {
        throw new SftpError("SFTP: boom");
      },
      read: async () => new Uint8Array(),
      close: () => void closed++,
    };
    const c = sftpExportsConnector({ connect: async () => session, server: "x", directory: "/exports", reader: posReader() });
    await expect(collect(c.incrementalSync({ organizationId: TEST_ORG, cursor: null }))).rejects.toThrow("boom");
    expect(closed).toBe(1);
  });

  it("declares deleting, renaming, moving, uploading and making folders as writes, and the gate turns them down", async () => {
    const s = await stub({ "items.csv": { data: ITEMS, mtime: T1 } });
    const c = connector(s);
    expect(c.writes).toBe(SFTP_EXPORTS_WRITES);
    expect(SFTP_EXPORTS_WRITES.map((w) => `${w.integration}:${w.name}`)).toEqual([
      "sftp_exports:delete_file",
      "sftp_exports:rename_file",
      "sftp_exports:move_file",
      "sftp_exports:upload_file",
      "sftp_exports:make_folder",
    ]);
    const audit = new InMemoryWriteAuditLog();
    const gate = new WriteGate({ organizationId: TEST_ORG, policy: READ_ONLY, audit });
    let performed = false;
    for (const action of c.writes ?? []) {
      await expect(gate.run(action, "sftp-test", async () => void (performed = true))).rejects.toBeInstanceOf(WritesDisabledError);
    }
    expect(performed).toBe(false);
    expect(audit.entries.map((e) => e.action)).toEqual(["delete_file", "rename_file", "move_file", "upload_file", "make_folder"]);
    // Each attempt is audited with the gate's turned-down outcome, never as performed.
    expect(new Set(audit.entries.map((e) => e.outcome)).size).toBe(1);
    expect(audit.entries[0]!.outcome).not.toBe("performed");
    // And a whole sync asks the server for nothing that changes it.
    await sync(c, testPipeline([], SCHEMAS));
    expect(s.writes).toEqual([]);
    expect(s.requests.every((r) => r.startsWith("OPENDIR ") || r.startsWith("OPEN r "))).toBe(true);
  });

  it("turns down a checkpoint that isn't its own", () => {
    const h = "a".repeat(64);
    const t = "2026-01-08T09:00:00.000Z";
    const good: SftpExportsCursor[] = [
      { target: h, seen: {}, current: null },
      { target: h, seen: { "a.csv": { size: 0, modifiedAt: t, sha256: null } }, current: { name: "b.csv", size: 3, modifiedAt: t, sha256: h, next: 0 } },
      { target: h, seen: { "store-1/a.csv": { size: 0, modifiedAt: t, sha256: null }, "a/b/c/d.csv": { size: 0, modifiedAt: t, sha256: null } }, current: { name: "x/b.csv", size: 3, modifiedAt: t, sha256: h, next: 0 }, skipped: h },
    ];
    for (const c of good) expect(parseSftpExportsCursor(JSON.stringify(c))).toEqual(c);
    expect(parseSftpExportsCursor(null)).toBeNull();
    const seen = (f: unknown) => JSON.stringify({ target: h, seen: { "a.csv": f }, current: null });
    const current = (f: unknown) => JSON.stringify({ target: h, seen: {}, current: f });
    const okCurrent = { name: "b.csv", size: 3, modifiedAt: t, sha256: h, next: 0 };
    const bad = [
      "{",
      "null",
      "[]",
      JSON.stringify({ target: "x", seen: {}, current: null }),
      JSON.stringify({ target: h, seen: null, current: null }),
      JSON.stringify({ target: h, seen: [], current: null }),
      JSON.stringify({ target: h, seen: {}, current: "x" }),
      JSON.stringify({ target: h, seen: { ".hidden": { size: 0, modifiedAt: t, sha256: null } }, current: null }),
      JSON.stringify({ target: h, seen: { "a/../b.csv": { size: 0, modifiedAt: t, sha256: null } }, current: null }),
      JSON.stringify({ target: h, seen: { "a//b.csv": { size: 0, modifiedAt: t, sha256: null } }, current: null }),
      JSON.stringify({ target: h, seen: { "/a.csv": { size: 0, modifiedAt: t, sha256: null } }, current: null }),
      JSON.stringify({ target: h, seen: { "a/b/c/d/e.csv": { size: 0, modifiedAt: t, sha256: null } }, current: null }),
      JSON.stringify({ target: h, seen: {}, current: null, skipped: "x" }),
      JSON.stringify({ target: h, seen: {}, current: null, skipped: 5 }),
      seen(null),
      seen({ size: -1, modifiedAt: t, sha256: null }),
      seen({ size: 1.5, modifiedAt: t, sha256: null }),
      seen({ size: 1, modifiedAt: "2026-01-08", sha256: null }),
      seen({ size: 1, modifiedAt: 5, sha256: null }),
      seen({ size: 1, modifiedAt: t, sha256: "abc" }),
      seen({ size: 1, modifiedAt: t, sha256: 7 }),
      current({ ...okCurrent, name: "a/.b" }),
      current({ ...okCurrent, name: "a/b/c/d/e" }),
      current({ ...okCurrent, name: 5 }),
      current({ ...okCurrent, sha256: null }),
      current({ ...okCurrent, next: -1 }),
      current({ ...okCurrent, next: 0.5 }),
      current({ ...okCurrent, size: -1 }),
    ];
    for (const raw of bad) expect(() => parseSftpExportsCursor(raw), raw).toThrow("SFTP exports checkpoint is not in the expected shape");
  });
});

describe("reading folders inside the folder", () => {
  const files = (): Record<string, StubFile> => ({
    "items.csv": { data: ITEMS, mtime: T1 },
    "store-1/sales.csv": { data: SALES, mtime: T2 },
    "store-2/sales.csv": { data: SALES.replace("Visa", "Amex"), mtime: T2 },
    "store-2/notes.txt": { data: "x", mtime: T2 },
    "a/b/c/sales.csv": { data: SALES.replace("R-100", "R-300"), mtime: T3 },
    "a/b/c/d/sales.csv": { data: SALES.replace("R-100", "R-400"), mtime: T3 },
    "linked": { data: "", mtime: T1, kind: "link" },
    "linked.csv": { data: "", mtime: T1, kind: "link" },
  });

  it("reads only the folder itself unless asked", async () => {
    const s = await stub(files());
    await collect(connector(s).historicalImport({ organizationId: TEST_ORG, cursor: null }));
    expect(opened(s)).toEqual(["items.csv"]);
    expect(s.requests.filter((r) => r.startsWith("OPENDIR "))).toEqual(["OPENDIR /exports"]);
  });

  it("reads subfolders three levels down, keyed by path, matching the pattern against names, never following links", async () => {
    const s = await stub(files());
    const p = testPipeline([], SCHEMAS);
    const report = await sync(connector(s, { recursive: true }), p);
    expect(report).toMatchObject({ deadLettered: 0 });
    expect(opened(s)).toEqual(["items.csv", "store-1/sales.csv", "store-2/sales.csv", "a/b/c/sales.csv"]);
    expect(Object.keys(parseSftpExportsCursor(report.cursor)!.seen).sort()).toEqual(["a/b/c/sales.csv", "items.csv", "store-1/sales.csv", "store-2/sales.csv"]);
    expect(s.requests.filter((r) => r.startsWith("OPENDIR ")).sort()).toEqual(["OPENDIR /exports", "OPENDIR /exports/a", "OPENDIR /exports/a/b", "OPENDIR /exports/a/b/c", "OPENDIR /exports/store-1", "OPENDIR /exports/store-2"]);
    // The pattern sees names, not paths.
    const named = await stub(files());
    await collect(connector(named, { recursive: true, pattern: "sales*.csv" }).historicalImport({ organizationId: TEST_ORG, cursor: null }));
    expect(opened(named)).toEqual(["store-1/sales.csv", "store-2/sales.csv", "a/b/c/sales.csv"]);
    // Same name in two folders: both read, and both skipped next time.
    expect(await sync(connector(s, { recursive: true }), p)).toMatchObject({ batches: 0 });
    expect(opened(s)).toHaveLength(4);
    expect(s.writes).toEqual([]);
  });

  it("names a subfolder's file by its path in a dead letter, and resumes it by path", async () => {
    const s = await stub({ "store-1/notes.csv": { data: "a,b\n1,2", mtime: T1 }, "store-1/sales.csv": { data: SALES, mtime: T2 } });
    const p = testPipeline([], SCHEMAS);
    await sync(connector(s, { recursive: true }), p);
    expect((p.memory.deadLetters[0]!.raw as { payload: { file: string } }).payload.file).toBe("store-1/notes.csv");
    const batches = await collect(connector(s, { recursive: true, batchSize: 1 }).historicalImport({ organizationId: TEST_ORG, cursor: null }));
    const mid = parseSftpExportsCursor(batches[1]!.cursor)!;
    expect(mid.current).toMatchObject({ name: "store-1/sales.csv", next: 1 });
    const rest = await collect(connector(s, { recursive: true, batchSize: 1 }).historicalImport({ organizationId: TEST_ORG, cursor: batches[1]!.cursor }));
    expect(rest.map((b) => b.events)).toEqual(batches.slice(2).map((b) => b.events));
  });

  it("lists at most the folder cap, reports the rest once, and keeps what it knew of them", async () => {
    const all: Record<string, StubFile> = { "a/sales.csv": { data: SALES, mtime: T1 }, "b/sales.csv": { data: SALES.replace("R-100", "R-200"), mtime: T1 }, "c/sales.csv": { data: SALES.replace("R-100", "R-300"), mtime: T1 } };
    const s = await stub(all);
    const p = testPipeline([], SCHEMAS);
    const full = await sync(connector(s, { recursive: true }), p);
    expect(Object.keys(parseSftpExportsCursor(full.cursor)!.seen)).toHaveLength(3);
    const capped = await sync(connector(s, { recursive: true, maxFolders: 3 }), p);
    expect(capped).toMatchObject({ deadLettered: 1 });
    const dead = p.memory.deadLetters[0]!.raw as { type: string; payload: unknown };
    expect(dead.type).toBe("sftp_exports.folders_not_read");
    expect(dead.payload).toEqual({ folders: 1, first: ["c"], reason: "more than 3 folders under SFTP_EXPORTS_DIR: these weren't listed. Point SFTP_EXPORTS_DIR at a narrower folder" });
    const cursor = parseSftpExportsCursor(capped.cursor)!;
    expect(Object.keys(cursor.seen).sort()).toEqual(["a/sales.csv", "b/sales.csv", "c/sales.csv"]);
    expect(cursor.skipped).toMatch(/^[0-9a-f]{64}$/);
    // Reported once, not every sync.
    expect(await sync(connector(s, { recursive: true, maxFolders: 3 }), p)).toMatchObject({ deadLettered: 0, batches: 0 });
    // A different set left out is reported again.
    const two = await sync(connector(s, { recursive: true, maxFolders: 2 }), p);
    expect(two).toMatchObject({ deadLettered: 1 });
    expect((p.memory.deadLetters[1]!.raw as { payload: { folders: number; first: string[] } }).payload).toMatchObject({ folders: 2, first: ["b", "c"] });
    // Under the cap again: nothing to report and nothing to read.
    expect(await sync(connector(s, { recursive: true }), p)).toMatchObject({ deadLettered: 0, batches: 0 });
    // The next checkpoint written carries no skipped folders.
    all["a/sales.csv"] = { data: SALES, mtime: T2 };
    const changed = await sync(connector(s, { recursive: true }), p);
    expect(parseSftpExportsCursor(changed.cursor)!.skipped).toBeUndefined();
    expect(() => connector(s, { maxFolders: 0 })).toThrow("maxFolders");
  });

  it("keeps a mid-file checkpoint when it reports folders left out", async () => {
    const s = await stub({ "sales.csv": { data: SALES, mtime: T1 }, "a/items.csv": { data: ITEMS, mtime: T1 } });
    const batches = await collect(connector(s, { batchSize: 1 }).historicalImport({ organizationId: TEST_ORG, cursor: null }));
    const mid = batches[0]!.cursor;
    const resumed = await collect(connector(s, { batchSize: 1, recursive: true, maxFolders: 1 }).historicalImport({ organizationId: TEST_ORG, cursor: mid }));
    expect(parseSftpExportsCursor(resumed[0]!.cursor)!.current).toMatchObject({ name: "sales.csv", next: 1 });
    expect(resumed[1]!.events).toEqual(batches[1]!.events);
  });
});

describe("export readers", () => {
  const file = { name: "items.csv", modifiedAt: "2026-01-08T09:00:00.000Z" };

  it("runs a file connector over just the one file", async () => {
    const events = await posReader().events(file, new TextEncoder().encode(ITEMS));
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ type: "inventory.received" });
  });

  it("says when the connector never opened the file", async () => {
    await expect(posReader().events({ ...file, name: "notes.csv" }, new Uint8Array())).rejects.toBeInstanceOf(ExportNotReadError);
    const edi = fileConnectorReader("edi_x12", (source) => ediX12Connector({ source }));
    await expect(edi.events(file, new Uint8Array())).rejects.toThrow("the edi_x12 reader doesn't read files named like this");
  });

  it("serves only that file, as text or bytes", async () => {
    const bytes = new TextEncoder().encode("hello");
    const seen: string[] = [];
    const reader = fileConnectorReader("probe", (source) => ({
      source: "probe",
      async *historicalImport() {
        seen.push(JSON.stringify(await source.list()));
        seen.push(await source.read(file.name));
        seen.push(String((await source.readBytes(file.name)).length));
        await source.read("other.csv").catch((e: Error) => seen.push(e.message));
        yield { events: [1], cursor: "" };
      },
      incrementalSync: () => (async function* () {})(),
    }));
    expect(await reader.events(file, bytes)).toEqual([1]);
    expect(seen).toEqual([JSON.stringify([file]), "hello", "5", "no file named other.csv"]);
  });

  it("passes on a reader that isn't an Error in the dead letter's reason", async () => {
    const p = testPipeline([], SCHEMAS);
    const session: SftpSession = {
      list: async () => [{ name: "a.csv", size: 1, modifiedAt: "2026-01-08T09:00:00.000Z" }],
      read: async () => new Uint8Array([65]),
      close: () => undefined,
    };
    const throwing = (thrown: unknown): ExportReader => ({ id: "x", events: () => Promise.reject(thrown) });
    await sync(sftpExportsConnector({ connect: async () => session, server: "x", directory: "/e", reader: throwing("plain") }), p);
    await sync(sftpExportsConnector({ connect: async () => session, server: "y", directory: "/e", reader: throwing(new Error("z".repeat(400))) }), p);
    const reasons = p.memory.deadLetters.map((d) => (d.raw as { payload: { reason: string } }).payload.reason);
    expect(reasons[0]).toBe("the reader failed");
    expect(reasons[1]).toBe(`Error: ${"z".repeat(293)}…`);
  });
});
