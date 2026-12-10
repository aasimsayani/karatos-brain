import { X509Certificate, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createServer as createNetServer, type AddressInfo, type Server, type Socket } from "node:net";
import { TLSSocket, createSecureContext, createServer as createTlsServer, type SecureVersion, type TLSSocket as TlsSocket } from "node:tls";
import { childrenOf, type StubFile } from "./sftp-server.js";

/**
 * An FTPS server inside the test process, bound to 127.0.0.1 on a free
 * port: no outside network, no FTP library. It speaks just enough FTP for
 * the pickup (AUTH TLS or implicit TLS, USER, PASS, PBSZ, PROT, TYPE, EPSV,
 * PASV, CWD, MLSD, LIST, RETR, QUIT), serves synthetic export files from
 * memory over TLS data connections, answers every command that would
 * change something with 550, and records every command line it receives
 * (the password masked) so tests can see exactly what a sync sent.
 *
 * Its certificate is made in the test by testCertificate: no key or
 * certificate sits in the repository.
 */

export interface TestCertificate {
  key: string;
  cert: string;
  /** As Node prints it: 32 upper-case hex pairs split by colons. */
  sha256: string;
}

// A few DER (ASN.1) encoders: just what one self-signed certificate needs.
const der = (tag: number, body: Buffer) => {
  const n = body.length;
  const length = n < 0x80 ? Buffer.from([n]) : n < 0x100 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 0xff]);
  return Buffer.concat([Buffer.from([tag]), length, body]);
};
const seq = (...items: Buffer[]) => der(0x30, Buffer.concat(items));
const oid = (dotted: string) => {
  const [a, b, ...rest] = dotted.split(".").map(Number) as [number, number, ...number[]];
  const bytes = [a * 40 + b];
  for (const n of rest) {
    const chunk = [n & 0x7f];
    for (let v = n >> 7; v > 0; v >>= 7) chunk.unshift((v & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return der(0x06, Buffer.from(bytes));
};
const utcTime = (date: Date) => der(0x17, Buffer.from(`${date.toISOString().slice(2, 19).replace(/[-T:]/g, "")}Z`));
const name = (cn: string) => seq(der(0x31, seq(oid("2.5.4.3"), der(0x0c, Buffer.from(cn)))));

/**
 * A fresh self-signed ECDSA P-256 certificate for localhost and
 * 127.0.0.1 (or the names given), valid from yesterday to tomorrow, built with node:crypto and
 * the encoders above, so no certificate library is needed.
 */
// Each its own subject by default, so certificates in one bundle are told apart by name, as real ones are.
export function testCertificate(cn = `test-${randomBytes(4).toString("hex")}.example.test`, names: { dns: string[]; loopbackIp: boolean } = { dns: ["localhost"], loopbackIp: true }): TestCertificate {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const ecdsaSha256 = seq(oid("1.2.840.10045.4.3.2"));
  const serial = randomBytes(8);
  // Positive and with no leading zero byte, as DER wants.
  serial[0] = (serial[0]! & 0x3f) | 0x40;
  const day = 86_400_000;
  const san = seq(...names.dns.map((n) => der(0x82, Buffer.from(n))), ...(names.loopbackIp ? [der(0x87, Buffer.from([127, 0, 0, 1]))] : []));
  const extensions = der(
    0xa3,
    seq(
      seq(oid("2.5.29.17"), der(0x04, san)),
      // A CA certificate, so it can stand as its own trust anchor in the tests that stand in for the system's CAs.
      seq(oid("2.5.29.19"), der(0x01, Buffer.from([0xff])), der(0x04, seq(der(0x01, Buffer.from([0xff]))))),
    ),
  );
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, serial),
    ecdsaSha256,
    name(cn),
    seq(utcTime(new Date(Date.now() - day)), utcTime(new Date(Date.now() + day))),
    name(cn),
    publicKey.export({ type: "spki", format: "der" }),
    extensions,
  );
  const signature = sign("sha256", tbs, privateKey);
  const certificate = seq(tbs, ecdsaSha256, der(0x03, Buffer.concat([Buffer.from([0]), signature])));
  const lines = certificate.toString("base64").match(/.{1,64}/g)!.join("\n");
  const cert = `-----BEGIN CERTIFICATE-----\n${lines}\n-----END CERTIFICATE-----\n`;
  const key = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  return { key, cert, sha256: new X509Certificate(cert).fingerprint256 };
}

export interface FtpsStubOptions {
  /** Files by path below `dir`. Change between syncs to simulate new exports. */
  files: Record<string, StubFile>;
  dir?: string;
  username?: string;
  password?: string;
  /** TLS from the first byte, as on port 990. Otherwise AUTH TLS. */
  implicit?: boolean;
  certificate?: TestCertificate;
  /** A different certificate on data connections, as a server in the middle might show. */
  dataCertificate?: TestCertificate;
  /** The newest TLS version offered. */
  maxVersion?: SecureVersion;
  declineAuth?: boolean;
  declinePbsz?: boolean;
  declineProt?: boolean;
  /** Answer MLSD with 502, so LIST is used. */
  noMlsd?: boolean;
  listStyle?: "unix" | "windows";
  /** Answer EPSV with 502, so PASV is used. */
  noEpsv?: boolean;
  /** The address PASV replies name; the client must ignore it. */
  pasvAddress?: string;
  /** Drop the control connection when the nth RETR of this server's life arrives (1-based). */
  dropOnRetr?: number;
  /** Send this many bytes after 234, before the TLS handshake. */
  injectAfterAuth?: string;
  /** Answer 150 only once the data connection is up, and 425 when its handshake fails, as some servers do. */
  waitForData?: boolean;
  /** Raw text sent in place of the greeting. */
  greeting?: string;
  /** Raw text sent in place of the answer to a verb, such as { TYPE: "" } to stay silent. */
  override?: Record<string, string>;
}

export interface FtpsStub {
  port: number;
  certificate: TestCertificate;
  /** Every command line received, such as RETR items.csv. PASS is recorded as PASS ***. */
  commands: string[];
  /** Commands that would change something on the server. Always turned down. */
  writes: string[];
  /** The verbs received before TLS was up. */
  plainCommands: string[];
  connections: number;
  dataConnections: number;
  options: FtpsStubOptions;
  close(): Promise<void>;
}

const WRITES = new Set(["STOR", "STOU", "APPE", "DELE", "RNFR", "RNTO", "MKD", "XMKD", "RMD", "XRMD", "SITE", "MFMT", "MFF", "SETSTAT"]);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n: number, width = 2) => String(n).padStart(width, "0");

function mlsdLine(name: string, f: StubFile) {
  const d = new Date(f.mtime * 1000);
  const modify = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  if (f.kind === "dir") return `type=dir;modify=${modify};perm=el; ${name}`;
  if (f.kind === "link") return `type=OS.unix=symlink;modify=${modify}; ${name}`;
  return `type=file;size=${Buffer.byteLength(f.data)};modify=${modify};perm=r; ${name}`;
}

function listLine(name: string, f: StubFile, style: "unix" | "windows") {
  const d = new Date(f.mtime * 1000);
  const size = f.kind === "dir" ? 4096 : Buffer.byteLength(f.data);
  if (style === "windows") {
    const h = d.getUTCHours();
    const time = `${pad(h % 12 === 0 ? 12 : h % 12)}:${pad(d.getUTCMinutes())}${h < 12 ? "AM" : "PM"}`;
    const what = f.kind === "dir" ? "<DIR>" : f.kind === "link" ? "<JUNCTION>" : String(size).padStart(14);
    return `${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}-${pad(d.getUTCFullYear() % 100)}  ${time}  ${what} ${name}`;
  }
  const mode = f.kind === "dir" ? "drwxr-xr-x" : f.kind === "link" ? "lrwxrwxrwx" : "-rw-r--r--";
  const shown = f.kind === "link" ? `${name} -> elsewhere.csv` : name;
  return `${mode}    1 exports  exports  ${String(size).padStart(8)} ${MONTHS[d.getUTCMonth()]} ${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} ${shown}`;
}

export async function startFtpsStub(options: FtpsStubOptions): Promise<FtpsStub> {
  const root = options.dir ?? "/exports";
  const certificate = options.certificate ?? testCertificate();
  const tlsOptions = (c: TestCertificate) => ({ key: c.key, cert: c.cert, ...(options.maxVersion ? { maxVersion: options.maxVersion, minVersion: "TLSv1" as SecureVersion } : {}) });
  const context = createSecureContext(tlsOptions(certificate));
  let retrs = 0;
  const live = new Set<Socket>();
  const passives = new Set<Server>();
  const stub: Omit<FtpsStub, "port" | "close"> = { certificate, commands: [], writes: [], plainCommands: [], connections: 0, dataConnections: 0, options };

  const below = (path: string) => (path === root ? "" : path.startsWith(`${root}/`) ? path.slice(root.length + 1) : null);

  function session(first: Socket | TlsSocket, secure: boolean) {
    stub.connections++;
    let socket = first;
    let buffer = "";
    let tls = secure;
    let user: string | null = null;
    let loggedIn = false;
    let prot = false;
    let cwd: string | null = null;
    let passive: Promise<TlsSocket> | null = null;
    const reply = (code: number, text: string) => socket.write(`${code} ${text}\r\n`);

    function openPassive(): Promise<number> {
      return new Promise((resolve) => {
        const server = createTlsServer(tlsOptions(options.dataCertificate ?? certificate));
        passives.add(server);
        passive = new Promise<TlsSocket>((resolveData, rejectData) => {
          const timer = setTimeout(() => rejectData(new Error("no data connection")), 5000);
          server.once("secureConnection", (data) => {
            clearTimeout(timer);
            stub.dataConnections++;
            server.close();
            resolveData(data);
          });
          server.on("tlsClientError", () => {
            clearTimeout(timer);
            server.close();
            rejectData(new Error("data handshake failed"));
          });
        });
        passive.catch(() => undefined);
        server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
      });
    }

    async function send(content: Buffer) {
      const pending = passive;
      passive = null;
      if (!pending) return reply(425, "Use EPSV or PASV first");
      if (!options.waitForData) reply(150, "Opening data connection");
      let data: TlsSocket;
      try {
        data = await pending;
      } catch {
        return reply(425, "No data connection");
      }
      if (options.waitForData) reply(150, "Opening data connection");
      data.on("error", () => undefined);
      const ok = await new Promise<boolean>((resolve) => {
        data.once("close", () => resolve(false));
        data.end(content, () => resolve(true));
      });
      if (ok) reply(226, "Transfer complete");
      else reply(426, "Connection closed; transfer aborted");
    }

    async function handle(line: string) {
      const space = line.indexOf(" ");
      const verb = (space < 0 ? line : line.slice(0, space)).toUpperCase();
      const arg = space < 0 ? "" : line.slice(space + 1);
      stub.commands.push(verb === "PASS" ? "PASS ***" : line);
      if (!tls) stub.plainCommands.push(verb);
      const raw = options.override?.[verb];
      if (raw !== undefined) {
        if (verb === "EPSV" || verb === "PASV") await openPassive();
        if (verb === "USER" && raw.startsWith("230")) loggedIn = true;
        if (raw !== "") socket.write(raw);
        // A transfer answered by hand closes its data connection empty.
        const pending = verb === "MLSD" || verb === "LIST" || verb === "RETR" ? passive : null;
        passive = null;
        if (pending) void pending.then((data) => data.end()).catch(() => undefined);
        return;
      }
      if (WRITES.has(verb)) {
        stub.writes.push(line);
        return reply(550, "Permission denied");
      }
      switch (verb) {
        case "AUTH": {
          if (options.implicit || tls) return reply(503, "Already in TLS");
          if (options.declineAuth || arg.toUpperCase() !== "TLS") return reply(504, "AUTH not available");
          // In one write, as an attacker on the path would slip it in.
          socket.write(`234 Proceed with negotiation\r\n${options.injectAfterAuth ?? ""}`);
          const raw = socket;
          raw.removeAllListeners("data");
          const upgraded = new TLSSocket(raw, { isServer: true, secureContext: context });
          upgraded.on("error", () => undefined);
          upgraded.on("data", onData);
          socket = upgraded;
          tls = true;
          return;
        }
        case "USER":
          user = arg;
          return reply(331, "Password required");
        case "PASS":
          if (user === (options.username ?? "exports") && arg === (options.password ?? "pw-for-tests-only")) {
            loggedIn = true;
            return reply(230, "Logged in");
          }
          return reply(530, `Login incorrect for ${arg}`);
        case "QUIT":
          reply(221, "Bye");
          return socket.end();
        default:
          break;
      }
      if (!loggedIn) return reply(530, "Not logged in");
      switch (verb) {
        case "PBSZ":
          return options.declinePbsz ? reply(502, "PBSZ not implemented") : reply(200, "PBSZ=0");
        case "PROT":
          if (options.declineProt || arg !== "P") return reply(536, "Only clear data channels here");
          prot = true;
          return reply(200, "Protection level set to P");
        case "TYPE":
          return reply(200, "Type set");
        case "CWD": {
          const rel = below(arg);
          if (rel === null || !childrenOf(options.files, rel)) return reply(550, "No such folder");
          cwd = rel;
          return reply(250, "Folder changed");
        }
        case "EPSV":
          if (options.noEpsv) return reply(502, "EPSV not implemented");
          return reply(229, `Entering Extended Passive Mode (|||${await openPassive()}|)`);
        case "PASV": {
          const port = await openPassive();
          const address = (options.pasvAddress ?? "127.0.0.1").split(".").join(",");
          return reply(227, `Entering Passive Mode (${address},${port >> 8},${port & 0xff}).`);
        }
        case "MLSD":
        case "LIST": {
          if (verb === "MLSD" && options.noMlsd) return reply(502, "MLSD not implemented");
          if (!prot) return reply(521, "PROT P required");
          const children = cwd === null ? null : childrenOf(options.files, cwd);
          if (!children) return reply(550, "No folder");
          const lines =
            verb === "MLSD"
              ? ["type=cdir;modify=20260101000000; .", "type=pdir;modify=20260101000000; ..", ...children.map(([n, f]) => mlsdLine(n, f))]
              : [...(options.listStyle === "windows" ? [] : ["total 8"]), ...children.map(([n, f]) => listLine(n, f, options.listStyle ?? "unix"))];
          return send(Buffer.from(lines.map((l) => `${l}\r\n`).join("")));
        }
        case "RETR": {
          retrs++;
          if (options.dropOnRetr !== undefined && retrs === options.dropOnRetr) {
            socket.destroy();
            return;
          }
          if (!prot) return reply(521, "PROT P required");
          const path = cwd === null ? null : cwd === "" ? arg : `${cwd}/${arg}`;
          const f = path !== null && Object.hasOwn(options.files, path) ? options.files[path] : undefined;
          if (!f || f.kind) return reply(550, "No such file");
          return send(Buffer.from(f.data));
        }
        default:
          return reply(502, "Command not implemented");
      }
    }

    let chain = Promise.resolve();
    function onData(chunk: Buffer) {
      buffer += chunk.toString("utf8");
      for (;;) {
        const end = buffer.indexOf("\r\n");
        if (end < 0) break;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        chain = chain.then(async () => void (await handle(line))).catch(() => undefined);
      }
    }
    socket.on("data", onData);
    if (options.greeting !== undefined) socket.write(options.greeting);
    else reply(220, "Test FTPS server ready");
  }

  const accept = (socket: Socket) => {
    live.add(socket);
    socket.on("close", () => live.delete(socket));
    socket.on("error", () => undefined);
  };
  const server: Server = options.implicit
    ? createTlsServer(tlsOptions(certificate), (socket) => {
        accept(socket);
        session(socket, true);
      })
    : createNetServer((socket) => {
        accept(socket);
        session(socket, false);
      });
  server.on("tlsClientError", () => undefined);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    ...stub,
    port,
    get commands() {
      return stub.commands;
    },
    get writes() {
      return stub.writes;
    },
    get plainCommands() {
      return stub.plainCommands;
    },
    get connections() {
      return stub.connections;
    },
    get dataConnections() {
      return stub.dataConnections;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of live) s.destroy();
        for (const p of passives) p.close();
        server.close(() => resolve());
      }),
  };
}
