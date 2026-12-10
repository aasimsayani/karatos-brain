import { afterEach, describe, expect, it } from "vitest";
import { InMemoryWriteAuditLog, READ_ONLY, WriteGate, WritesDisabledError, runSync, type Connector } from "@karatos/core";
import { RETAIL_DEPARTMENTS, combineDepartments } from "@karatos/retail";
import { TEST_ORG, checkConnectorSync, testPipeline } from "@karatos/connector-testkit";
import {
  FTP_READ_COMMANDS,
  FtpsCertificateError,
  FtpsError,
  GENERIC_POS_PROFILE,
  SFTP_EXPORTS_WRITES,
  SftpConfigError,
  SftpError,
  SftpFileTooLargeError,
  certificateFingerprint,
  checkFtpsServer,
  epsvPort,
  exportProtocol,
  fileConnectorReader,
  ftpCommand,
  ftpsSession,
  inventoryPosConnector,
  listingEntries,
  mlsdTime,
  parseListLine,
  parseMlsdLine,
  parseSftpExportsCursor,
  pasvPort,
  recursiveSetting,
  tlsCaCertificates,
  sftpExportsConnector,
  type ExportReader,
  type FtpsServerSettings,
  type FtpsSessionOptions,
  type SftpExportsOptions,
} from "../src/index.js";
import { startFtpsStub, testCertificate, type FtpsStub, type FtpsStubOptions } from "./ftps-server.js";
import type { StubFile } from "./sftp-server.js";

const SCHEMAS = combineDepartments(RETAIL_DEPARTMENTS).payloadSchemas;
const NOW = () => new Date("2026-01-10T00:00:00Z");
const T1 = Date.parse("2026-01-08T09:00:00Z") / 1000;
const T2 = T1 + 3600;
const PASSWORD = "pw-for-tests-only";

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

const posReader = (): ExportReader => fileConnectorReader("inventory_pos", (source) => inventoryPosConnector({ source, profile: GENERIC_POS_PROFILE, now: NOW }));

const stubs: FtpsStub[] = [];
afterEach(async () => {
  await Promise.all(stubs.splice(0).map((s) => s.close()));
});
async function stub(files: Record<string, StubFile>, extra: Partial<FtpsStubOptions> = {}) {
  const s = await startFtpsStub({ files, ...extra });
  stubs.push(s);
  return s;
}

const settingsFor = (s: FtpsStub, over: Partial<FtpsServerSettings> = {}): FtpsServerSettings => ({
  host: "127.0.0.1",
  port: s.port,
  username: "exports",
  password: PASSWORD,
  implicit: s.options.implicit === true,
  ca: s.certificate.cert,
  certSha256: s.certificate.sha256,
  ...over,
});
const OPTIONS: FtpsSessionOptions = { timeoutMs: 3000, now: NOW };
const open = (s: FtpsStub, over: Partial<FtpsServerSettings> = {}, options: FtpsSessionOptions = OPTIONS) => ftpsSession(settingsFor(s, over), options);
const verbs = (s: FtpsStub) => s.commands.map((c) => c.split(" ")[0]!);
const retrieved = (s: FtpsStub) => s.commands.filter((c) => c.startsWith("RETR ")).map((c) => c.slice(5));
const fail = <T>(p: Promise<T>) => p.then(() => null, (e: unknown) => e as Error);

function connector(s: FtpsStub, over: Partial<SftpExportsOptions> = {}): Connector {
  return sftpExportsConnector({
    connect: () => open(s),
    server: `ftps://exports@127.0.0.1:${s.port}`,
    directory: "/exports",
    reader: posReader(),
    now: NOW,
    ...over,
  });
}
const sync = (c: Connector, p: ReturnType<typeof testPipeline>, attempts = 3) =>
  runSync({ connector: c, mode: "historical", pipeline: p.pipeline, memory: p.memory, organizationId: TEST_ORG, attempts, sleep: async () => {} });

describe("FTPS settings", () => {
  it("takes sftp unless told otherwise, and names plain FTP as never used", () => {
    expect(exportProtocol(undefined)).toBe("sftp");
    expect(exportProtocol(" ")).toBe("sftp");
    expect(exportProtocol("sftp")).toBe("sftp");
    expect(exportProtocol(" FTPS ")).toBe("ftps");
    expect(exportProtocol("ftps_implicit")).toBe("ftps_implicit");
    expect(() => exportProtocol("ftp")).toThrow("SFTP_EXPORTS_PROTOCOL can't be ftp: plain FTP sends the password and every file in clear text");
    expect(() => exportProtocol("FTP")).toThrow(SftpConfigError);
    expect(() => exportProtocol("scp")).toThrow("SFTP_EXPORTS_PROTOCOL must be sftp, ftps or ftps_implicit");
  });

  it("reads a certificate fingerprint with colons or without, in either case", () => {
    const hex = "0123456789abcdef".repeat(4);
    const colons = hex.toUpperCase().match(/../g)!.join(":");
    expect(certificateFingerprint(colons)).toBe(hex.toUpperCase());
    expect(certificateFingerprint(` ${colons.toLowerCase()} `)).toBe(hex.toUpperCase());
    expect(certificateFingerprint(hex)).toBe(hex.toUpperCase());
    for (const bad of [hex.slice(1), `${hex}0`, hex.replace("a", "g"), colons.replace(":", "-"), colons.replace("01", "0G"), `SHA256:${hex}`, ""]) {
      expect(() => certificateFingerprint(bad), bad).toThrow("SFTP_EXPORTS_TLS_CERT_SHA256 must be the certificate's SHA-256 fingerprint");
    }
  });

  it("takes a host, user and password, with the port for the TLS mode", () => {
    const base = { host: "ftp.example.test", username: "exports", password: "x" };
    expect(checkFtpsServer(base)).toEqual({ host: "ftp.example.test", port: 21, username: "exports", password: "x", implicit: false });
    expect(checkFtpsServer({ ...base, implicit: true })).toMatchObject({ port: 990, implicit: true });
    expect(checkFtpsServer({ ...base, port: 2121, host: " 10.0.0.5 " })).toMatchObject({ port: 2121, host: "10.0.0.5" });
    expect(checkFtpsServer({ ...base, certSha256: "ab".repeat(32) })).toMatchObject({ certSha256: "AB".repeat(32) });
    expect(checkFtpsServer({ ...base, certSha256: "  " })).not.toHaveProperty("certSha256");
    const bad: [Partial<FtpsServerSettings>, string][] = [
      [{ host: "ftps://ftp.example.test" }, "SFTP_EXPORTS_HOST must be a host name or IP address, such as ftp.example.test"],
      [{ port: 0 }, "SFTP_EXPORTS_PORT"],
      [{ port: 65536 }, "SFTP_EXPORTS_PORT"],
      [{ username: "a b" }, "SFTP_EXPORTS_USERNAME"],
      [{ password: "" }, "set SFTP_EXPORTS_PASSWORD: FTPS signs in with a password"],
      [{ password: "secret\r\nDELE x" }, "SFTP_EXPORTS_PASSWORD must be one line"],
      [{ password: "secret\0" }, "SFTP_EXPORTS_PASSWORD must be one line"],
      [{ password: "s".repeat(513) }, "SFTP_EXPORTS_PASSWORD must be one line of at most 512 characters"],
      [{ certSha256: "secret" }, "SFTP_EXPORTS_TLS_CERT_SHA256"],
    ];
    for (const [over, message] of bad) {
      const error = (() => {
        try {
          checkFtpsServer({ ...base, ...over });
          return null;
        } catch (e) {
          return e as Error;
        }
      })();
      expect(error, message).toBeInstanceOf(SftpConfigError);
      expect(error!.message).toContain(message);
      expect(error!.message).not.toContain("secret");
    }
    expect(checkFtpsServer({ ...base, password: "s".repeat(512) }).password).toHaveLength(512);
  });

  it("reads the trusted certificates as PEM or base64, checking each one", () => {
    const one = testCertificate();
    const two = testCertificate();
    expect(tlsCaCertificates(`\n${one.cert}\n`)).toBe(one.cert);
    expect(tlsCaCertificates(Buffer.from(one.cert).toString("base64"))).toBe(one.cert);
    expect(tlsCaCertificates(`${one.cert}\n\n${two.cert}`)).toBe(`${one.cert.trim()}\n${two.cert}`);
    expect(checkFtpsServer({ host: "ftp.example.test", username: "u", password: "p", ca: one.cert })).toMatchObject({ ca: one.cert });
    expect(checkFtpsServer({ host: "ftp.example.test", username: "u", password: "p", ca: " " })).not.toHaveProperty("ca");
    const body = one.cert.split("\n").slice(1, -2).join("\n");
    for (const bad of [
      "secret",
      body,
      one.cert.replace("-----END CERTIFICATE-----", ""),
      one.cert.replace(body, body.slice(0, -24)),
      `${one.cert}secret${two.cert}`,
      `${one.cert}-----BEGIN CERTIFICATE-----\nAAAA`,
      Buffer.from("secret text that is not a certificate").toString("base64"),
      `${one.cert}${two.cert.repeat(200)}`,
      [["-----BEGIN", "KEY-----"].join(" PRIVATE "), "secret", ["-----END", "KEY-----"].join(" PRIVATE ")].join("\n"),
    ]) {
      expect(() => tlsCaCertificates(bad), bad.slice(0, 40)).toThrow("SFTP_EXPORTS_TLS_CA must be the server's certificate, or its CA's, as PEM");
      expect(() => checkFtpsServer({ host: "ftp.example.test", username: "u", password: "p", ca: bad })).toThrow(SftpConfigError);
    }
  });

  it("reads the recursive switch", () => {
    for (const off of [undefined, "", "false", "No", "0"]) expect(recursiveSetting(off)).toBe(false);
    for (const on of ["true", " TRUE ", "yes", "1"]) expect(recursiveSetting(on)).toBe(true);
    expect(() => recursiveSetting("sometimes")).toThrow("SFTP_EXPORTS_RECURSIVE must be true or false");
  });
});

describe("FTP commands and replies", () => {
  it("sends only read-only commands, one line each", () => {
    expect(ftpCommand("RETR", "items.csv")).toBe("RETR items.csv\r\n");
    expect(ftpCommand("MLSD")).toBe("MLSD\r\n");
    expect([...FTP_READ_COMMANDS].sort()).toEqual(["AUTH", "CWD", "EPSV", "LIST", "MLSD", "PASS", "PASV", "PBSZ", "PROT", "QUIT", "RETR", "TYPE", "USER"]);
    for (const write of ["STOR", "DELE", "RNFR", "RNTO", "MKD", "RMD", "APPE", "STOU", "SITE", "XMKD", "retr"]) {
      expect(() => ftpCommand(write, "x"), write).toThrow(`${write.slice(0, 8)} is not a read-only command, so it is never sent`);
    }
    expect(() => ftpCommand("RETR", "a.csv\r\nDELE a.csv")).toThrow("RETR needs one line of argument");
    expect(() => ftpCommand("RETR", "a\nb")).toThrow(FtpsError);
    expect(() => ftpCommand("RETR", "a\0b")).toThrow(FtpsError);
    expect(() => ftpCommand("CWD", "")).toThrow("CWD needs one line of argument");
  });

  it("reads the port from EPSV and PASV replies, never PASV's address", () => {
    expect(epsvPort("Entering Extended Passive Mode (|||50123|)")).toBe(50123);
    expect(epsvPort("ok (!!!21!)")).toBe(21);
    expect(epsvPort("(|||65535|)")).toBe(65535);
    for (const bad of ["no port", "(|||0|)", "(|||65536|)", "(|||123456|)", "(||1|2|)", "(||12|)", "(|||12|", "(|||12a|)", "(1112)", "(|||12)", "(|||12||)", "( ||| )", "(|"]) expect(epsvPort(bad), bad).toBeNull();
    expect(pasvPort("Entering Passive Mode (10,255,255,1,195,203).")).toBe(195 * 256 + 203);
    expect(pasvPort("Entering Passive Mode 127,0,0,1,0,21")).toBe(21);
    expect(pasvPort("=127,0,0,1,4,1")).toBe(1025);
    // The first run of six numbers counts.
    expect(pasvPort("1,2 then (9,9,9,9,1,2) and (9,9,9,9,3,4)")).toBe(258);
    for (const bad of ["no numbers", "(1,2,3,4,5)", "(1,2,3,4,5,256)", "(1,2,3,4,0,0)", "(1,2,3,4,1000,1)", "(1,2,3,4,5,6789)"]) expect(pasvPort(bad), bad).toBeNull();
    expect(pasvPort("(1,2,3,4,5,6,7)")).toBe(5 * 256 + 6);
    // Long hostile input is read in one pass.
    const started = Date.now();
    expect(pasvPort(`${"1,".repeat(50_000)}x`)).toBe(1 * 256 + 1);
    expect(epsvPort(`(${"|".repeat(100_000)}`)).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("reads MLSD lines, keeping only files and folders", () => {
    expect(mlsdTime("20260108090000")).toBe("2026-01-08T09:00:00.000Z");
    expect(mlsdTime("20260108090000.789")).toBe("2026-01-08T09:00:00.000Z");
    for (const bad of ["2026010809000", "20260108090000.", "20260108090000.x", "2026010809000x", "20261308090000", "20260230090000", "20260100090000", "20260108240000", "20260108096000", "19690101000000"]) {
      expect(mlsdTime(bad), bad).toBeNull();
    }
    expect(mlsdTime("20261231235960")).toBe("2026-12-31T23:59:59.000Z");
    expect(parseMlsdLine("type=file;size=12;modify=20260108090000; items.csv")).toEqual({ name: "items.csv", size: 12, modifiedAt: "2026-01-08T09:00:00.000Z" });
    expect(parseMlsdLine("Size=12;Type=File;Modify=20260108090000;UNIX.mode=0644; with space.csv")).toEqual({ name: "with space.csv", size: 12, modifiedAt: "2026-01-08T09:00:00.000Z" });
    expect(parseMlsdLine("type=dir;modify=20260108090000; store-1")).toEqual({ name: "store-1", size: 0, modifiedAt: "2026-01-08T09:00:00.000Z", folder: true });
    expect(parseMlsdLine("type=dir; store-2")).toEqual({ name: "store-2", size: 0, modifiedAt: "1970-01-01T00:00:00.000Z", folder: true });
    for (const bad of [
      "type=cdir;modify=20260108090000; .",
      "type=pdir;modify=20260108090000; ..",
      "type=cdir;modify=20260108090000; exports",
      "type=OS.unix=symlink;modify=20260108090000; link.csv",
      "type=OS.unix=slink:/etc;modify=20260108090000; link2",
      "type=file;size=12; nomodify.csv",
      "type=file;modify=20260108090000; nosize.csv",
      "type=file;size=-1;modify=20260108090000; neg.csv",
      "type=file;size=1234567890123456;modify=20260108090000; huge.csv",
      "type=file;size=1;modify=20260108090000; .hidden.csv",
      "type=file;size=1;modify=20260108090000; a/b.csv",
      "type=file;size=1;modify=20260108090000;",
      " items.csv",
      "",
      "size=1;modify=20260108090000; untyped.csv",
    ]) {
      expect(parseMlsdLine(bad), bad).toBeNull();
    }
  });

  it("keeps each name in a listing once, the first", () => {
    const listing = Buffer.from("type=file;size=1;modify=20260108090000; a.csv\r\ntype=file;size=2;modify=20260108090000; a.csv\nnonsense\r\ntype=dir; b\n");
    expect(listingEntries(listing, parseMlsdLine)).toEqual([
      { name: "a.csv", size: 1, modifiedAt: "2026-01-08T09:00:00.000Z" },
      { name: "b", size: 0, modifiedAt: "1970-01-01T00:00:00.000Z", folder: true },
    ]);
  });

  it("reads Unix and Windows LIST lines conservatively", () => {
    const now = new Date("2026-03-01T12:00:00Z");
    expect(parseListLine("-rw-r--r--    1 exports  exports      1234 Jan 08 09:00 items.csv", now)).toEqual({ name: "items.csv", size: 1234, modifiedAt: "2026-01-08T09:00:00.000Z" });
    // No year and later than now: last year.
    expect(parseListLine("-rw-r--r-- 1 o g 5 Dec 31 23:59 old.csv", now)!.modifiedAt).toBe("2025-12-31T23:59:00.000Z");
    expect(parseListLine("-rw-r--r-- 1 o g 5 Mar 02 11:00 tomorrow.csv", now)!.modifiedAt).toBe("2026-03-02T11:00:00.000Z");
    expect(parseListLine("-rw-r--r-- 1 o g 5 Mar 02 12:01 later.csv", now)!.modifiedAt).toBe("2025-03-02T12:01:00.000Z");
    expect(parseListLine("-rw-r--r-- 1 o g 5 jun 3 2024 year.csv", now)).toEqual({ name: "year.csv", size: 5, modifiedAt: "2024-06-03T00:00:00.000Z" });
    expect(parseListLine("drwxr-xr-x 2 o g 4096 Jan 08 09:00 store-1", now)).toEqual({ name: "store-1", size: 0, modifiedAt: "2026-01-08T09:00:00.000Z", folder: true });
    expect(parseListLine("-rw-r--r-- 1 o g 5 Jan 08 09:00 two  spaces.csv", now)!.name).toBe("two  spaces.csv");
    expect(parseListLine("01-08-26  09:00AM                 1234 items.csv", now)).toEqual({ name: "items.csv", size: 1234, modifiedAt: "2026-01-08T09:00:00.000Z" });
    expect(parseListLine("01-08-2026  12:30PM  <DIR>  store-1", now)).toEqual({ name: "store-1", size: 0, modifiedAt: "2026-01-08T12:30:00.000Z", folder: true });
    expect(parseListLine("12-31-99  12:05AM  7 y2k.csv", now)!.modifiedAt).toBe("1999-12-31T00:05:00.000Z");
    expect(parseListLine("01-08-26  01:00pm  7 pm.csv", now)!.modifiedAt).toBe("2026-01-08T13:00:00.000Z");
    for (const bad of [
      "total 8",
      "lrwxrwxrwx 1 o g 9 Jan 08 09:00 link.csv -> items.csv",
      "crw-r--r-- 1 o g 9 Jan 08 09:00 device",
      "prw-r--r-- 1 o g 9 Jan 08 09:00 fifo",
      "-rw-r--r-- 1 o 1234 Jan 08 09:00 nogroup.csv",
      "-rw-r--r-- 1 o g 12x Jan 08 09:00 size.csv",
      "-rw-r--r-- 1 o g 1234567890123456 Jan 08 09:00 huge.csv",
      "-rw-r--r-- 1 o g 12 Foo 08 09:00 month.csv",
      "-rw-r--r-- 1 o g 12 Jan 008 09:00 day.csv",
      "-rw-r--r-- 1 o g 12 Jan 32 09:00 day.csv",
      "-rw-r--r-- 1 o g 12 Jan 0 09:00 day.csv",
      "-rw-r--r-- 1 o g 12 Feb 30 2025 feb.csv",
      "-rw-r--r-- 1 o g 12 Jan 08 9:00 clock.csv",
      "-rw-r--r-- 1 o g 12 Jan 08 09-00 clock.csv",
      "-rw-r--r-- 1 o g 12 Jan 08 25:00 clock.csv",
      "-rw-r--r-- 1 o g 12 Jan 08 09:0x clock.csv",
      "-rw-r--r-- 1 o g 12 Jan 08 202 year.csv",
      "-rw-r--r-- 1 o g 12 Jan 08 09:00 .hidden.csv",
      "-rw-r--r-- 1 o g 12 Jan 08 09:00",
      "-rw-r--r--+ 1 o g 12 Jan 08 09:00 acl.csv",
      "01-08-26  09:00AM  <JUNCTION>  link",
      "01-08-26  09:00AM  12x  size.csv",
      "01-08-26  13:00AM  12  clock.csv",
      "01-08-26  00:00AM  12  clock.csv",
      "01-08-26  09:00XM  12  half.csv",
      "01-08-26  0900AM  12  clock.csv",
      "01/08/26  09:00AM  12  date.csv",
      "01-08-2  09:00AM  12  date.csv",
      "0x-08-26  09:00AM  12  date.csv",
      "01-x8-26  09:00AM  12  date.csv",
      "13-08-26  09:00AM  12  month.csv",
      "01-08-26  09:00AM  12  .hidden",
      "01-08-26  09:00AM  1234567890123456  huge.csv",
      "",
      "garbage",
    ]) {
      expect(parseListLine(bad, now), bad).toBeNull();
    }
    // A long hostile line is read in one pass.
    const started = Date.now();
    expect(parseListLine(`-rw-r--r--${" ".repeat(200_000)}x`, now)).toBeNull();
    expect(parseListLine(" ".repeat(200_000), now)).toBeNull();
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe("the FTPS session", () => {
  it("starts TLS before anything else, signs in, protects the data channel and lists and downloads", async () => {
    const s = await stub({ "items.csv": { data: ITEMS, mtime: T1 }, "store-1/sales.csv": { data: SALES, mtime: T2 }, "link.csv": { data: "", mtime: T1, kind: "link" }, ".hidden.csv": { data: "x", mtime: T1 } });
    const session = await open(s);
    expect(await session.list("/exports")).toEqual([
      { name: "items.csv", size: Buffer.byteLength(ITEMS), modifiedAt: "2026-01-08T09:00:00.000Z" },
      { name: "store-1", size: 0, modifiedAt: "2026-01-08T10:00:00.000Z", folder: true },
    ]);
    expect(new TextDecoder().decode(await session.read("/exports", "items.csv", 1_000_000))).toBe(ITEMS);
    expect(await session.list("/exports/store-1")).toEqual([{ name: "sales.csv", size: Buffer.byteLength(SALES), modifiedAt: "2026-01-08T10:00:00.000Z" }]);
    expect(new TextDecoder().decode(await session.read("/exports/store-1", "sales.csv", 1_000_000))).toBe(SALES);
    // The folder is entered once while it doesn't change.
    await session.list("/exports/store-1");
    session.close();
    await new Promise((r) => setTimeout(r, 50));
    expect(s.plainCommands).toEqual(["AUTH"]);
    expect(s.commands.slice(0, 6)).toEqual(["AUTH TLS", "USER exports", "PASS ***", "PBSZ 0", "PROT P", "TYPE I"]);
    expect(s.commands.filter((c) => c.startsWith("CWD "))).toEqual(["CWD /exports", "CWD /exports/store-1"]);
    expect(s.commands.at(-1)).toBe("QUIT");
    expect(s.writes).toEqual([]);
    expect(verbs(s).every((v) => FTP_READ_COMMANDS.includes(v))).toBe(true);
  });

  it("speaks TLS from the first byte in implicit mode", async () => {
    const s = await stub({ "items.csv": { data: ITEMS, mtime: T1 } }, { implicit: true });
    const session = await open(s);
    expect(await session.list("/exports")).toHaveLength(1);
    session.close();
    expect(s.plainCommands).toEqual([]);
    expect(s.commands[0]).toBe("USER exports");
  });

  it("trusts the server's own certificate given as PEM, alone, as base64 or in a bundle, with or without a pin", async () => {
    const s = await stub({ "items.csv": { data: ITEMS, mtime: T1 } });
    const { certSha256: _, ...unpinned } = settingsFor(s);
    const other = testCertificate();
    for (const ca of [s.certificate.cert, Buffer.from(s.certificate.cert).toString("base64"), `${other.cert}${s.certificate.cert}`]) {
      const session = await ftpsSession({ ...unpinned, ca }, OPTIONS);
      expect(await session.list("/exports")).toHaveLength(1);
      session.close();
    }
  });

  it("turns down a certificate from another CA, before sending any credential", async () => {
    for (const implicit of [false, true]) {
      const s = await stub({}, { implicit });
      const other = testCertificate();
      const error = await fail(open(s, { ca: other.cert, certSha256: s.certificate.sha256 }));
      expect(error).toBeInstanceOf(FtpsError);
      expect(error).not.toBeInstanceOf(FtpsCertificateError);
      expect(verbs(s)).toEqual(implicit ? [] : ["AUTH"]);
    }
  });

  it("turns down a certificate that doesn't name the host, even when it is the trusted one and pinned", async () => {
    for (const implicit of [false, true]) {
      const certificate = testCertificate("ftp.example.test", { dns: ["ftp.example.test"], loopbackIp: false });
      const s = await stub({}, { implicit, certificate });
      const error = await fail(open(s));
      expect(error).toBeInstanceOf(FtpsError);
      expect(error!.message).toContain("ERR_TLS_CERT_ALTNAME_INVALID");
      expect(verbs(s)).toEqual(implicit ? [] : ["AUTH"]);
    }
  });

  it("turns down a self-signed certificate when no CA is given, pin or not, before sending any credential", async () => {
    for (const implicit of [false, true]) {
      const s = await stub({}, { implicit });
      const { ca: _, ...systemCas } = settingsFor(s);
      const error = await fail(ftpsSession(systemCas, OPTIONS));
      expect(error).toBeInstanceOf(FtpsError);
      expect(error!.message).toMatch(/^FTPS: .*self-signed/);
      expect(verbs(s)).not.toContain("USER");
      expect(verbs(s)).not.toContain("PASS");
    }
  });

  it("turns down a trusted certificate that isn't the pinned one, before sending any credential", async () => {
    for (const implicit of [false, true]) {
      const s = await stub({}, { implicit });
      const other = testCertificate();
      const error = await fail(open(s, { certSha256: other.sha256 }));
      expect(error).toBeInstanceOf(FtpsCertificateError);
      expect((error as FtpsCertificateError).presented).toBe(s.certificate.sha256.split(":").join(""));
      expect(error!.message).toContain("SFTP_EXPORTS_TLS_CERT_SHA256");
      expect(error!.message).not.toContain(PASSWORD);
      expect(verbs(s)).toEqual(implicit ? [] : ["AUTH"]);
    }
  });

  it("names the certificate when a server answers a failed data handshake with 425", async () => {
    const dataCertificate = testCertificate();
    const s = await stub({ "items.csv": { data: ITEMS, mtime: T1 } }, { dataCertificate, waitForData: true });
    const session = await open(s, { ca: `${s.certificate.cert}${dataCertificate.cert}` });
    await expect(session.list("/exports")).rejects.toBeInstanceOf(FtpsCertificateError);
    session.close();
  });

  it("leaves a session whose transfer didn't finish", async () => {
    const s = await stub({ "items.csv": { data: ITEMS, mtime: T1 } }, { override: { RETR: "150 Here\r\n451 Local error\r\n" } });
    const session = await open(s);
    await expect(session.read("/exports", "items.csv", 1000)).rejects.toThrow("FTPS: RETR didn't finish: the server answered 451 Local error");
    await expect(session.list("/exports")).rejects.toThrow("FTPS: RETR didn't finish");
    session.close();
  });

  it("checks the data connection's certificate too", async () => {
    const dataCertificate = testCertificate();
    const s = await stub({ "items.csv": { data: ITEMS, mtime: T1 } }, { dataCertificate });
    // Both trusted, so it is the pin that turns the data connection down.
    const session = await open(s, { ca: `${s.certificate.cert}${dataCertificate.cert}` });
    const error = await fail(session.list("/exports"));
    expect(error).toBeInstanceOf(FtpsCertificateError);
    expect((error as FtpsCertificateError).presented).toBe(s.options.dataCertificate!.sha256.split(":").join(""));
    // The session is left; nothing more is asked.
    await expect(session.read("/exports", "items.csv", 100)).rejects.toBeInstanceOf(SftpError);
    expect(verbs(s)).not.toContain("RETR");
    // And without a pin, the data connection must chain to the trusted CA as well.
    const s2 = await stub({ "items.csv": { data: ITEMS, mtime: T1 } }, { dataCertificate: testCertificate() });
    const { certSha256: _, ...unpinned } = settingsFor(s2);
    const session2 = await ftpsSession(unpinned, OPTIONS);
    const untrusted = await fail(session2.list("/exports"));
    expect(untrusted).toBeInstanceOf(FtpsError);
    expect(untrusted).not.toBeInstanceOf(FtpsCertificateError);
    expect(untrusted!.message).toContain("self-signed");
  });

  it("turns down plain FTP: a server that won't start TLS gets nothing", async () => {
    const s = await stub({}, { declineAuth: true });
    const error = await fail(open(s));
    expect(error).toBeInstanceOf(FtpsError);
    expect(error!.message).toBe("FTPS: the server won't start TLS (AUTH TLS answered 504 AUTH not available). Plain FTP is never used: nothing was sent");
    expect(s.commands).toEqual(["AUTH TLS"]);
  });

  it("turns down bytes slipped in after the server agreed to TLS", async () => {
    const s = await stub({}, { injectAfterAuth: "230 Logged in\r\n" });
    const error = await fail(open(s));
    expect(error!.message).toBe("FTPS: the server sent more after agreeing to TLS");
    expect(s.commands).toEqual(["AUTH TLS"]);
  });

  it("turns down a server that won't protect the data channel, reading nothing", async () => {
    for (const [over, which] of [
      [{ declineProt: true }, "PROT P answered 536"],
      [{ declinePbsz: true }, "PBSZ 0 answered 502"],
    ] as const) {
      const s = await stub({ "items.csv": { data: ITEMS, mtime: T1 } }, over);
      const error = await fail(open(s));
      expect(error).toBeInstanceOf(FtpsError);
      expect(error!.message).toContain(`won't protect the data channel (${which}`);
      expect(error!.message).toContain("files would cross in clear text");
      expect(verbs(s).filter((v) => ["EPSV", "PASV", "MLSD", "LIST", "RETR"].includes(v))).toEqual([]);
    }
  });

  it("turns down a wrong password without repeating it, even when the server does", async () => {
    const s = await stub({});
    const error = await fail(open(s, { password: "wrong-pw-for-tests" }));
    expect(error).toBeInstanceOf(FtpsError);
    expect(error!.message).toBe("FTPS: the server turned down SFTP_EXPORTS_USERNAME and SFTP_EXPORTS_PASSWORD (530)");
    const s2 = await stub({});
    const user = await fail(open(s2, { username: "nobody" }));
    expect(user!.message).toContain("turned down SFTP_EXPORTS_USERNAME and SFTP_EXPORTS_PASSWORD");
  });

  it("won't go below TLS 1.2", async () => {
    const s = await stub({}, { maxVersion: "TLSv1.1" });
    const error = await fail(open(s));
    expect(error).toBeInstanceOf(FtpsError);
    expect(verbs(s)).not.toContain("USER");
  });

  it("falls back to PASV and connects to the control host, never the address PASV names", async () => {
    const s = await stub({ "items.csv": { data: ITEMS, mtime: T1 } }, { noEpsv: true, pasvAddress: "10.255.255.1" });
    const session = await open(s);
    expect(await session.list("/exports")).toHaveLength(1);
    expect(await session.read("/exports", "items.csv", 1_000_000)).toHaveLength(Buffer.byteLength(ITEMS));
    session.close();
    // EPSV is tried once, then PASV for the rest of the session.
    expect(verbs(s).filter((v) => v === "EPSV" || v === "PASV")).toEqual(["EPSV", "PASV", "PASV"]);
    expect(s.dataConnections).toBe(2);
  });

  it("falls back to LIST when MLSD isn't there, Unix or Windows style, leaving links out", async () => {
    for (const listStyle of ["unix", "windows"] as const) {
      const s = await stub(
        { "items.csv": { data: ITEMS, mtime: T1 }, "store-1/sales.csv": { data: SALES, mtime: T1 }, "link.csv": { data: "", mtime: T1, kind: "link" } },
        { noMlsd: true, listStyle },
      );
      const session = await open(s);
      expect(await session.list("/exports")).toEqual([
        { name: "items.csv", size: Buffer.byteLength(ITEMS), modifiedAt: "2026-01-08T09:00:00.000Z" },
        { name: "store-1", size: 0, modifiedAt: "2026-01-08T09:00:00.000Z", folder: true },
      ]);
      expect(await session.list("/exports/store-1")).toHaveLength(1);
      session.close();
      expect(verbs(s).filter((v) => v === "MLSD" || v === "LIST")).toEqual(["MLSD", "LIST", "LIST"]);
    }
  });

  it("stops a download just past the cap and carries on", async () => {
    const big = "y".repeat(300_000);
    const s = await stub({ "big.csv": { data: big, mtime: T1 }, "items.csv": { data: ITEMS, mtime: T1 } });
    const session = await open(s);
    expect((await session.read("/exports", "big.csv", 300_000)).length).toBe(300_000);
    const error = await fail(session.read("/exports", "big.csv", 70_000));
    expect(error).toBeInstanceOf(SftpFileTooLargeError);
    expect(error).toMatchObject({ file: "big.csv", maxBytes: 70_000 });
    // The session is still usable, and a file exactly at the cap is read.
    expect(new TextDecoder().decode(await session.read("/exports", "items.csv", 1_000_000))).toBe(ITEMS);
    expect(await session.read("/exports", "items.csv", Buffer.byteLength(ITEMS))).toHaveLength(Buffer.byteLength(ITEMS));
    await expect(session.read("/exports", "items.csv", Buffer.byteLength(ITEMS) - 1)).rejects.toBeInstanceOf(SftpFileTooLargeError);
    session.close();
  });

  it("reports a missing file or folder, and turns down a name that isn't plain without sending it", async () => {
    const s = await stub({ "items.csv": { data: ITEMS, mtime: T1 } });
    const session = await open(s);
    await expect(session.read("/exports", "missing.csv", 10)).rejects.toThrow('FTPS: can\'t download "/exports/missing.csv": the server answered 550 No such file');
    await expect(session.list("/nowhere")).rejects.toThrow('FTPS: can\'t open the folder "/nowhere": the server answered 550 No such folder');
    await expect(session.read("/exports", "../etc/passwd", 10)).rejects.toThrow("not a plain file name");
    expect(s.commands.some((c) => c.includes(".."))).toBe(false);
    // Still usable after the refusals.
    expect(await session.list("/exports")).toHaveLength(1);
    session.close();
  });

  it("reports a server that can't be reached", async () => {
    const s = await stub({});
    const port = s.port;
    await s.close();
    stubs.length = 0;
    for (const implicit of [false, true]) {
      const error = await fail(ftpsSession({ host: "127.0.0.1", port, username: "exports", password: PASSWORD, implicit }, OPTIONS));
      expect(error).toBeInstanceOf(FtpsError);
      expect(error!.message).toMatch(/^FTPS: .*(ECONN[A-Z]+).* \(\1\)$/);
    }
  });

  it("reads replies of several lines, and turns down ones that aren't FTP or are too big", async () => {
    const good = await stub({ "items.csv": { data: ITEMS, mtime: T1 } }, { greeting: "220-Welcome\r\n220-to the test server\n220 Ready\r\n", override: { TYPE: "200-Binary\r\n not a code\r\n200 Done\r\n" } });
    const session = await open(good);
    expect(await session.list("/exports")).toHaveLength(1);
    session.close();
    const cases: [Partial<FtpsStubOptions>, string][] = [
      [{ greeting: "hello\r\n" }, "FTPS: the server sent something that isn't an FTP reply"],
      [{ greeting: "22 short\r\n" }, "FTPS: the server sent something that isn't an FTP reply"],
      [{ greeting: "2x0 Ready\r\n" }, "FTPS: the server sent something that isn't an FTP reply"],
      [{ greeting: "220Ready\r\n" }, "FTPS: the server sent something that isn't an FTP reply"],
      [{ greeting: "421 Too many users\r\n" }, "FTPS: the server's greeting: the server answered 421 Too many users"],
      [{ greeting: `220-${"x\r\n".repeat(600)}220 Ready\r\n` }, "FTPS: the server sent a reply of more than 500 lines"],
      [{ greeting: `220 ${"x".repeat(9000)}\r\n` }, "FTPS: the server sent a reply line longer than 8192 bytes"],
      [{ greeting: `220 ${"x".repeat(9000)}` }, "FTPS: the server sent a reply line longer than 8192 bytes"],
      [{ greeting: "" }, "FTPS: the server stopped answering"],
      [{ override: { TYPE: "" } }, "FTPS: the server stopped answering"],
      [{ override: { TYPE: "504 No binary here\r\n" } }, "FTPS: binary mode: the server answered 504 No binary here"],
      [{ override: { USER: "332 Need account\r\n" } }, "FTPS: the server turned down SFTP_EXPORTS_USERNAME (332)"],
      [{ override: { USER: "230 Already in\r\n" } }, ""],
    ];
    for (const [over, message] of cases) {
      const s = await stub({ "items.csv": { data: ITEMS, mtime: T1 } }, over);
      const result = await ftpsSession(settingsFor(s), { ...OPTIONS, timeoutMs: 300 }).then(
        (ok) => (ok.close(), null),
        (e: unknown) => e as Error,
      );
      if (message === "") {
        expect(result, JSON.stringify(over).slice(0, 80)).toBeNull();
        expect(verbs(s)).not.toContain("PASS");
      } else {
        expect(result, JSON.stringify(over).slice(0, 80)).toBeInstanceOf(FtpsError);
        expect(result!.message).toBe(message);
      }
    }
  });

  it("turns down an EPSV or PASV reply without a port, and an MLSD the server turns down for another reason", async () => {
    const cases: [Partial<FtpsStubOptions>, string][] = [
      [{ override: { EPSV: "229 Entering Extended Passive Mode\r\n" } }, "FTPS: the EPSV reply has no port in it"],
      [{ override: { EPSV: "421 Closing\r\n" } }, "FTPS: passive mode: the server answered 421 Closing"],
      [{ noEpsv: true, override: { PASV: "227 Entering Passive Mode\r\n" } }, "FTPS: the PASV reply has no port in it"],
      [{ noEpsv: true, override: { PASV: "502 No\r\n" } }, "FTPS: passive mode: the server answered 502 No"],
      [{ override: { MLSD: "550 Not allowed\r\n" } }, 'FTPS: listing "/exports": the server answered 550 Not allowed'],
      [{ noMlsd: true, override: { LIST: "550 Not allowed\r\n" } }, 'FTPS: listing "/exports": the server answered 550 Not allowed'],
      [{ override: { MLSD: "150 Here it comes\r\n451 Local error\r\n" } }, "FTPS: MLSD didn't finish: the server answered 451 Local error"],
    ];
    for (const [over, message] of cases) {
      const s = await stub({ "items.csv": { data: ITEMS, mtime: T1 } }, over);
      const session = await open(s, {}, { ...OPTIONS, timeoutMs: 1000 });
      const error = await fail(session.list("/exports"));
      expect(error, message).toBeInstanceOf(FtpsError);
      expect(error!.message).toBe(message);
      session.close();
    }
    // MLSD not understood (500) or not implemented for that argument (504) falls back as 502 does.
    for (const code of ["500", "504"]) {
      const s = await stub({ "items.csv": { data: ITEMS, mtime: T1 } }, { override: { MLSD: `${code} What\r\n` } });
      const session = await open(s);
      expect(await session.list("/exports")).toHaveLength(1);
      session.close();
      expect(verbs(s)).toContain("LIST");
    }
  });

  it("fails a request when the connection drops under it, and every later one", async () => {
    const s = await stub({ "items.csv": { data: ITEMS, mtime: T1 } }, { dropOnRetr: 1 });
    const session = await open(s);
    await expect(session.read("/exports", "items.csv", 1_000_000)).rejects.toBeInstanceOf(FtpsError);
    await expect(session.list("/exports")).rejects.toBeInstanceOf(FtpsError);
    session.close();
  });
});

describe("the export pickup over FTPS", () => {
  it("runs every runSync scenario over a real FTPS session, folders included", async () => {
    const s = await stub({
      "items.csv": { data: ITEMS, mtime: T1 },
      "store-1/sales.csv": { data: SALES, mtime: T2 },
      "readme.txt": { data: "not matched", mtime: T1 },
    });
    const result = await checkConnectorSync({ makeConnector: () => connector(s, { batchSize: 1, recursive: true }), payloadSchemas: SCHEMAS, expected: { ingested: 4 } });
    expect(result.full.batches).toBeGreaterThan(2);
    expect(retrieved(s)).not.toContain("readme.txt");
    expect(s.writes).toEqual([]);
  });

  it("skips unchanged files without downloading, keyed by path", async () => {
    const s = await stub({ "items.csv": { data: ITEMS, mtime: T1 }, "store-1/sales.csv": { data: SALES, mtime: T2 }, "store-2/sales.csv": { data: SALES.replace("Visa", "Amex"), mtime: T2 } }, { noMlsd: true });
    const p = testPipeline([], SCHEMAS);
    const first = await sync(connector(s, { recursive: true }), p);
    expect(first).toMatchObject({ deadLettered: 0 });
    expect(Object.keys(parseSftpExportsCursor(first.cursor)!.seen).sort()).toEqual(["items.csv", "store-1/sales.csv", "store-2/sales.csv"]);
    expect(retrieved(s)).toEqual(["items.csv", "sales.csv", "sales.csv"]);
    expect(await sync(connector(s, { recursive: true }), p)).toMatchObject({ batches: 0 });
    expect(retrieved(s)).toHaveLength(3);
  });

  it("retries when the connection drops mid-download and resumes without duplicates", async () => {
    const s = await stub({ "items.csv": { data: ITEMS, mtime: T1 }, "sales.csv": { data: SALES, mtime: T2 } }, { dropOnRetr: 2 });
    const p = testPipeline([], SCHEMAS);
    expect(await sync(connector(s), p)).toMatchObject({ ingested: 4, duplicates: 0, deadLettered: 0 });
    expect(s.connections).toBe(2);
    expect(retrieved(s)).toEqual(["items.csv", "sales.csv", "sales.csv"]);
  });

  it("dead-letters a file over the cap by its listed size without downloading it", async () => {
    const s = await stub({ "items.csv": { data: ITEMS, mtime: T1 } });
    const p = testPipeline([], SCHEMAS);
    expect(await sync(connector(s, { maxFileBytes: 10 }), p)).toMatchObject({ deadLettered: 1 });
    expect(retrieved(s)).toEqual([]);
  });

  it("declares every write, the gate turns them all down, and a sync sends none", async () => {
    const s = await stub({ "items.csv": { data: ITEMS, mtime: T1 }, "store-1/sales.csv": { data: SALES, mtime: T2 } });
    const c = connector(s, { recursive: true });
    expect(SFTP_EXPORTS_WRITES.map((w) => w.name)).toEqual(["delete_file", "rename_file", "move_file", "upload_file", "make_folder"]);
    const audit = new InMemoryWriteAuditLog();
    const gate = new WriteGate({ organizationId: TEST_ORG, policy: READ_ONLY, audit });
    let performed = false;
    for (const action of c.writes ?? []) {
      await expect(gate.run(action, "ftps-test", async () => void (performed = true))).rejects.toBeInstanceOf(WritesDisabledError);
    }
    expect(performed).toBe(false);
    expect(audit.entries.map((e) => e.action)).toEqual(["delete_file", "rename_file", "move_file", "upload_file", "make_folder"]);
    await sync(c, testPipeline([], SCHEMAS));
    expect(s.writes).toEqual([]);
    for (const write of ["STOR", "DELE", "RNFR", "RNTO", "MKD", "RMD", "APPE", "SITE"]) expect(verbs(s)).not.toContain(write);
    expect(verbs(s).every((v) => FTP_READ_COMMANDS.includes(v))).toBe(true);
    expect(verbs(s)).toEqual(expect.arrayContaining(["AUTH", "USER", "PASS", "PBSZ", "PROT", "TYPE", "CWD", "EPSV", "MLSD", "RETR"]));
  });
});
