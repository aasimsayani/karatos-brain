import { generateKeyPairSync } from "node:crypto";
import type { AddressInfo } from "node:net";
import ssh2, { type Connection, type ParsedKey, type SFTPWrapper } from "ssh2";
import { hostKeyFingerprint } from "@karatos/connectors";

/**
 * An SFTP server inside the test process, on ssh2's own server mode, bound
 * to 127.0.0.1 on a free port: no outside network. It serves one folder of
 * synthetic export files, turns down every request that would change
 * anything, and records each request so tests can see what a sync asked for.
 */

const { Server, utils } = ssh2;
const { OPEN_MODE, STATUS_CODE } = utils.sftp;

export interface StubFile {
  data: string | Uint8Array;
  /** Seconds since 1970. */
  mtime: number;
  /** Defaults to a regular file. */
  kind?: "file" | "dir" | "link";
}

/**
 * What is directly in one folder: files keyed by path below the served
 * folder ("sub/a.csv"), with the folders a deeper path implies. "" is the
 * served folder itself. Null when the path isn't a folder.
 */
export function childrenOf(files: Record<string, StubFile>, folder: string): [string, StubFile][] | null {
  const out = new Map<string, StubFile>();
  let exists = folder === "";
  for (const [path, file] of Object.entries(files)) {
    if (path === folder && file.kind === "dir") exists = true;
    const rest = folder === "" ? path : path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : null;
    if (rest === null) continue;
    exists = true;
    const slash = rest.indexOf("/");
    if (slash < 0) out.set(rest, file);
    else if (!out.has(rest.slice(0, slash))) out.set(rest.slice(0, slash), { data: "", mtime: file.mtime, kind: "dir" });
  }
  return exists ? [...out.entries()] : null;
}

export interface StubOptions {
  /** Files by path below `dir` (sub/a.csv for one in a subfolder). Change between syncs to simulate new exports. */
  files: Record<string, StubFile>;
  dir?: string;
  username?: string;
  password?: string;
  /** The OpenSSH public key the user may sign in with. */
  publicKey?: string;
  /** Drop the connection when the nth READ of this server's life arrives (1-based). */
  dropOnRead?: number;
}

export interface SftpStub {
  port: number;
  hostKeyFingerprint: string;
  /** Every request by type, such as OPEN r report.csv. */
  requests: string[];
  /** Requests that would change something on the server. Always turned down. */
  writes: string[];
  connections: number;
  authAttempts: { method: string; username: string }[];
  options: StubOptions;
  close(): Promise<void>;
}

/**
 * A fresh ECDSA P-256 key pair: the private key as PEM, the public key in
 * OpenSSH's one-line form. Made with node:crypto, because ssh2's own
 * generator now and then writes an ed25519 key its parser rejects.
 */
export function keyPair(): { private: string; public: string } {
  const pem = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "sec1", format: "pem" }).toString();
  const key = parsed(pem);
  return { private: pem, public: `${key.type} ${key.getPublicSSH().toString("base64")}` };
}

const parsed = (key: string) => {
  const k = utils.parseKey(key);
  if (k instanceof Error) throw k;
  return k as ParsedKey;
};

const S_IFREG = 0o100644;
const S_IFDIR = 0o040755;
const S_IFLNK = 0o120777;

export async function startSftpStub(options: StubOptions, hostKey = keyPair().private): Promise<SftpStub> {
  const dir = options.dir ?? "/exports";
  const host = parsed(hostKey);
  const allowed = options.publicKey ? parsed(options.publicKey) : null;
  let reads = 0;
  const stub: Omit<SftpStub, "port" | "close"> = {
    hostKeyFingerprint: hostKeyFingerprint(host.getPublicSSH()),
    requests: [],
    writes: [],
    connections: 0,
    authAttempts: [],
    options,
  };
  const live = new Set<Connection>();

  const server = new Server({ hostKeys: [hostKey] }, (client) => {
    stub.connections++;
    live.add(client);
    client.on("close", () => live.delete(client));
    client.on("error", () => undefined);
    client.on("authentication", (ctx) => {
      stub.authAttempts.push({ method: ctx.method, username: ctx.username });
      const user = ctx.username === (options.username ?? "exports");
      if (user && ctx.method === "password" && options.password !== undefined && ctx.password === options.password) return ctx.accept();
      if (user && ctx.method === "publickey" && allowed && ctx.key.algo === allowed.type && ctx.key.data.equals(allowed.getPublicSSH())) {
        if (!ctx.signature || !ctx.blob) return ctx.accept();
        if (allowed.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true) return ctx.accept();
      }
      ctx.reject(["password", "publickey"]);
    });
    client.on("ready", () => {
      client.on("session", (accept) => {
        accept().on("sftp", (acceptSftp) => serve(acceptSftp(), client));
      });
    });
  });

  function attrs(f: StubFile) {
    const size = f.kind === "dir" ? 4096 : typeof f.data === "string" ? Buffer.byteLength(f.data) : f.data.length;
    const mode = f.kind === "dir" ? S_IFDIR : f.kind === "link" ? S_IFLNK : S_IFREG;
    return { mode, uid: 1000, gid: 1000, size, atime: f.mtime, mtime: f.mtime };
  }

  function serve(sftp: SFTPWrapper, client: Connection) {
    type Handle = { dir: true; listed: boolean; path: string } | { dir: false; data: Buffer };
    const handles = new Map<string, Handle>();
    let n = 0;
    const below = (path: string) => (path === dir ? "" : path.startsWith(`${dir}/`) ? path.slice(dir.length + 1) : null);
    const handle = (value: Handle) => {
      const h = Buffer.from(`h${n++}`);
      handles.set(h.toString(), value);
      return h;
    };
    const deny = (what: string) => (reqid: number) => {
      stub.requests.push(what);
      stub.writes.push(what);
      sftp.status(reqid, STATUS_CODE.PERMISSION_DENIED);
    };
    sftp.on("REALPATH", (reqid, path) => sftp.name(reqid, [{ filename: path, longname: path, attrs: {} as never }]));
    sftp.on("OPENDIR", (reqid, path) => {
      stub.requests.push(`OPENDIR ${path}`);
      const rel = below(path);
      if (rel === null || !childrenOf(options.files, rel)) return sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE);
      sftp.handle(reqid, handle({ dir: true, listed: false, path: rel }));
    });
    sftp.on("READDIR", (reqid, h) => {
      const d = handles.get(h.toString());
      if (!d || !d.dir) return sftp.status(reqid, STATUS_CODE.FAILURE);
      if (d.listed) return sftp.status(reqid, STATUS_CODE.EOF);
      d.listed = true;
      const entries = (childrenOf(options.files, d.path) ?? []).map(([filename, f]) => ({ filename, longname: filename, attrs: attrs(f) }));
      sftp.name(reqid, [{ filename: ".", longname: ".", attrs: attrs({ data: "", mtime: 0, kind: "dir" }) }, ...entries]);
    });
    sftp.on("OPEN", (reqid, filename, flags) => {
      if (flags !== OPEN_MODE.READ) return deny(`OPEN ${utils.sftp.flagsToString(flags)} ${filename}`)(reqid);
      stub.requests.push(`OPEN r ${filename}`);
      const name = below(filename);
      const f = name !== null && Object.hasOwn(options.files, name) ? options.files[name] : undefined;
      if (!f || f.kind) return sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE);
      sftp.handle(reqid, handle({ dir: false, data: Buffer.from(f.data) }));
    });
    sftp.on("READ", (reqid, h, offset, length) => {
      reads++;
      if (options.dropOnRead !== undefined && reads === options.dropOnRead) {
        client.end();
        return;
      }
      const f = handles.get(h.toString());
      if (!f || f.dir) return sftp.status(reqid, STATUS_CODE.FAILURE);
      if (offset >= f.data.length) return sftp.status(reqid, STATUS_CODE.EOF);
      sftp.data(reqid, f.data.subarray(offset, offset + length));
    });
    sftp.on("CLOSE", (reqid, h) => {
      handles.delete(h.toString());
      sftp.status(reqid, STATUS_CODE.OK);
    });
    for (const what of ["REMOVE", "RENAME", "WRITE", "SETSTAT", "FSETSTAT", "MKDIR", "RMDIR", "SYMLINK"] as const) {
      sftp.on(what as "REMOVE", deny(what));
    }
  }

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    ...stub,
    port,
    get requests() {
      return stub.requests;
    },
    get writes() {
      return stub.writes;
    },
    get connections() {
      return stub.connections;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const c of live) c.end();
        server.close(() => resolve());
      }),
  };
}
