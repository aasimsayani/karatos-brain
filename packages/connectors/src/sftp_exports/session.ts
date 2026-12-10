import { createHash } from "node:crypto";
import { Client, type ConnectConfig, type SFTPWrapper } from "ssh2";
import { checkSftpServer, type SftpServerSettings } from "./settings.js";

/**
 * One read-only SFTP session: list a folder, download a file. Nothing else
 * is offered, so nothing on the server can be deleted, renamed, moved or
 * written through it; files are opened with the read flag only.
 *
 * The server's host key must match the pinned SHA-256 fingerprint before
 * any password or key is sent: on a mismatch the connection is dropped and
 * the error names both fingerprints (they are public) but no credential.
 */

/** A regular file in the folder, or a folder inside it, as the server lists it. */
export interface RemoteFile {
  name: string;
  size: number;
  /** ISO time from the server's modification time, in whole seconds. */
  modifiedAt: string;
  /** Set on a folder; only read when SFTP_EXPORTS_RECURSIVE is on. */
  folder?: true;
}

/**
 * One read-only session with the export server, SFTP or FTPS: list a
 * folder, download a file. Nothing else is offered.
 */
export interface SftpSession {
  /** Regular files and folders directly in the folder. Links, hidden names and anything else are left out. */
  list(dir: string): Promise<RemoteFile[]>;
  /** A file's bytes. Throws SftpFileTooLargeError, having read no more than maxBytes + 1, when it is bigger. */
  read(dir: string, name: string, maxBytes: number): Promise<Uint8Array>;
  close(): void;
}

export class SftpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SftpError";
  }
}

/** The server isn't the one pinned. Never retried into success: the setting or the server must change. */
export class SftpHostKeyError extends SftpError {
  constructor(readonly presented: string) {
    super(`would not connect: the server's host key is ${presented}, not the one in SFTP_EXPORTS_HOST_KEY_SHA256. Ask whoever runs the server whether its key changed before changing the setting`);
    this.name = "SftpHostKeyError";
  }
}

export class SftpFileTooLargeError extends SftpError {
  constructor(
    readonly file: string,
    readonly maxBytes: number,
  ) {
    super(`${file} is bigger than ${maxBytes} bytes`);
    this.name = "SftpFileTooLargeError";
  }
}

/** OpenSSH's fingerprint of a host key blob: SHA256: and the unpadded base64 of its SHA-256. */
export const hostKeyFingerprint = (key: Uint8Array) => `SHA256:${createHash("sha256").update(key).digest("base64").replace(/=+$/, "")}`;

const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const CHUNK = 64 * 1024;

/** A name from one folder's listing that is safe to join to that folder. */
export const plainFileName = (name: string) => name.length > 0 && name.length <= 255 && !name.startsWith(".") && !/[/\\\x00-\x1f\x7f]/.test(name);

/** A file's path below SFTP_EXPORTS_DIR, as the checkpoint keys it: plain names joined by single slashes, at most four deep. */
export const plainRelativePath = (path: string) => {
  const parts = path.split("/");
  return parts.length <= 4 && parts.every(plainFileName);
};

export const joinPath = (dir: string, name: string) => (dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`);
const join = joinPath;

/** ssh2's error message and code, which it never fills with a credential. */
const described = (error: unknown) => {
  const e = error as { code?: unknown; message?: unknown } | null;
  const code = typeof e?.code === "string" || typeof e?.code === "number" ? ` (${e.code})` : "";
  const message = typeof e?.message === "string" ? e.message : "unknown error";
  return new SftpError(`SFTP: ${message.slice(0, 200)}${code}`);
};

export interface Ssh2SessionOptions {
  /** How long to wait for the server to be ready. 20 seconds unless set. */
  readyTimeoutMs?: number;
  /** Replaced in tests. */
  client?: () => Client;
}

export async function ssh2Session(settings: SftpServerSettings, options: Ssh2SessionOptions = {}): Promise<SftpSession> {
  const server = checkSftpServer(settings);
  const client = (options.client ?? (() => new Client()))();
  let presented: string | null = null;
  const config: ConnectConfig = {
    host: server.host,
    port: server.port,
    username: server.username,
    readyTimeout: options.readyTimeoutMs ?? 20_000,
    keepaliveInterval: 15_000,
    keepaliveCountMax: 3,
    // Checked before authentication, so no credential reaches a server that isn't the pinned one.
    hostVerifier: (key: Buffer) => {
      const fingerprint = hostKeyFingerprint(key);
      if (fingerprint === server.hostKeySha256) return true;
      presented = fingerprint;
      return false;
    },
    ...(server.privateKey !== undefined ? { privateKey: server.privateKey, ...(server.passphrase !== undefined ? { passphrase: server.passphrase } : {}) } : {}),
    ...(server.password !== undefined ? { password: server.password } : {}),
  };

  const sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
    const fail = (error: unknown) => {
      client.end();
      reject(presented !== null ? new SftpHostKeyError(presented) : described(error));
    };
    client.once("error", fail);
    client.once("ready", () => {
      client.sftp((error, wrapper) => (error ? fail(error) : resolve(wrapper)));
    });
    try {
      client.connect(config);
    } catch (error) {
      fail(error);
    }
  });
  // Later connection errors surface through the pending request; keep one from going unhandled.
  let lost: SftpError | null = null;
  client.on("error", (error) => void (lost = described(error)));
  client.on("close", () => void (lost ??= new SftpError("SFTP: the connection closed")));

  const call = <T>(run: (done: (error: Error | null | undefined, value?: T) => void) => void) =>
    new Promise<T>((resolve, reject) => {
      if (lost) return reject(lost);
      const onClose = () => reject(lost ?? new SftpError("SFTP: the connection closed"));
      client.once("close", onClose);
      run((error, value) => {
        client.off("close", onClose);
        if (error) reject(described(error));
        else resolve(value as T);
      });
    });

  async function list(dir: string): Promise<RemoteFile[]> {
    // With a path, ssh2 opens the folder, reads it to the end and closes it.
    const entries = await call<{ filename: string; attrs: { mode: number; size: number; mtime: number } }[]>((done) => sftp.readdir(dir, done));
    // The attributes are the entry's own (lstat), so a link is a link and is never followed.
    const out: RemoteFile[] = [];
    for (const { filename, attrs } of entries) {
      if (!plainFileName(filename)) continue;
      const type = attrs.mode & S_IFMT;
      const modifiedAt = new Date(attrs.mtime * 1000).toISOString();
      if (type === S_IFREG) out.push({ name: filename, size: attrs.size, modifiedAt });
      else if (type === S_IFDIR) out.push({ name: filename, size: 0, modifiedAt, folder: true });
    }
    return out;
  }

  async function read(dir: string, name: string, maxBytes: number): Promise<Uint8Array> {
    if (!plainFileName(name)) throw new SftpError(`not a plain file name: ${JSON.stringify(name.slice(0, 80))}`);
    const handle = await call<Buffer>((done) => sftp.open(join(dir, name), "r", done));
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const buffer = Buffer.alloc(CHUNK);
        const got = await call<number>((done) => sftp.read(handle, buffer, 0, CHUNK, total, (error, bytesRead) => done(error, bytesRead)));
        if (got === 0) break;
        total += got;
        if (total > maxBytes) throw new SftpFileTooLargeError(name, maxBytes);
        chunks.push(buffer.subarray(0, got));
      }
    } finally {
      await call((done) => sftp.close(handle, done)).catch(() => undefined);
    }
    return new Uint8Array(Buffer.concat(chunks));
  }

  return { list, read, close: () => client.end() };
}
