import { isIP, connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect, type ConnectionOptions, type TLSSocket } from "node:tls";
import { checkFtpsServer, type FtpsServerSettings } from "./settings.js";
import { SftpError, SftpFileTooLargeError, joinPath, plainFileName, type RemoteFile, type SftpSession } from "./session.js";

/**
 * A small read-only FTPS client on node:net and node:tls, for export
 * servers that only speak FTP. It does what the pickup needs and nothing
 * more: sign in inside TLS, protect the data channel, list a folder and
 * download a file.
 *
 * - TLS first. Explicit TLS sends AUTH TLS before anything else and stops
 *   if the server won't; implicit TLS (port 990) starts the handshake on
 *   connect. The user name and password only ever cross inside TLS.
 * - TLS 1.2 or later, and Node verifies the certificate before any
 *   credential is sent: its chain, against the system's CAs or the
 *   certificate or CA in SFTP_EXPORTS_TLS_CA (for a self-signed server),
 *   and that it names the host. Verification is never turned off. An
 *   optional SHA-256 pin is checked on top. Every data connection is
 *   checked the same way.
 * - PBSZ 0 and PROT P are required. A server that won't protect the data
 *   channel is left, since the files would cross in clear text.
 * - Passive mode only: EPSV, then PASV, always to the control connection's
 *   own host. The address a PASV reply carries is ignored, so a server
 *   (or anyone rewriting its replies) can't point the data connection at
 *   another machine.
 * - MLSD lists a folder; LIST is the fallback, read conservatively: lines
 *   that aren't plainly a file or a folder are skipped.
 * - Only these commands can be sent. STOR, DELE, RNFR, RNTO, MKD and every
 *   other command that changes the server are turned down by ftpCommand before
 *   they reach the socket.
 *
 * Server replies are read with loops and indexOf, never regular
 * expressions, so a hostile reply can't make parsing slow.
 */

/** Every command this client can send. Nothing here changes the server. */
export const FTP_READ_COMMANDS: readonly string[] = ["AUTH", "USER", "PASS", "PBSZ", "PROT", "TYPE", "EPSV", "PASV", "CWD", "MLSD", "LIST", "RETR", "QUIT"];

export class FtpsError extends SftpError {
  constructor(message: string) {
    super(message);
    this.name = "FtpsError";
  }
}

/** The certificate isn't the pinned one. Never retried into success: the setting or the server must change. */
export class FtpsCertificateError extends FtpsError {
  constructor(readonly presented: string) {
    super(`FTPS: would not sign in: the server's certificate fingerprint is ${presented}, not the one in SFTP_EXPORTS_TLS_CERT_SHA256. Ask whoever runs the server whether its certificate changed before changing the setting`);
    this.name = "FtpsCertificateError";
  }
}

const hasControl = (value: string) => {
  for (const c of value) if (c === "\r" || c === "\n" || c === "\0") return true;
  return false;
};

/** One command line. Throws, sending nothing, for a command off the read-only list or an argument that would add a line. */
export function ftpCommand(verb: string, arg?: string): string {
  if (!FTP_READ_COMMANDS.includes(verb)) throw new FtpsError(`FTPS: ${verb.slice(0, 8)} is not a read-only command, so it is never sent`);
  if (arg !== undefined && (arg === "" || hasControl(arg))) throw new FtpsError(`FTPS: ${verb} needs one line of argument`);
  return arg === undefined ? `${verb}\r\n` : `${verb} ${arg}\r\n`;
}

export interface FtpReply {
  code: number;
  /** The reply's text, every line joined by a newline. */
  text: string;
}

const MAX_LINE = 8192;
const MAX_REPLY_LINES = 500;
/** A listing bigger than this is turned down rather than held in memory. */
const MAX_LISTING_BYTES = 32 * 1024 * 1024;

const isDigit = (c: string | undefined) => c !== undefined && c >= "0" && c <= "9";
const digitsOnly = (s: string) => {
  if (s.length === 0) return false;
  for (const c of s) if (!isDigit(c)) return false;
  return true;
};

/** A reply's text cut to printable ASCII, for an error message. Never used for what the server says after PASS. */
const shown = (reply: FtpReply) => {
  let out = "";
  for (const c of reply.text) {
    if (out.length >= 120) break;
    out += c >= " " && c <= "~" ? c : " ";
  }
  return `${reply.code} ${out.trim()}`;
};

/**
 * Reads replies off the control connection: lines ending in LF (CR
 * optional), a reply being one line "NNN text" or several from "NNN-" to
 * "NNN ".
 */
class ReplyReader {
  /** How long a reply may take once one is due. */
  constructor(private readonly timeoutMs: number) {}

  private buffer: Buffer = Buffer.alloc(0);
  private lines: string[] = [];
  private waiting: { resolve: (line: string) => void; reject: (error: Error) => void } | null = null;
  private failed: Error | null = null;

  push(chunk: Buffer) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    for (;;) {
      const end = this.buffer.indexOf(0x0a);
      if (end < 0) break;
      let line = this.buffer.subarray(0, end).toString("utf8");
      this.buffer = this.buffer.subarray(end + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (end > MAX_LINE) return this.fail(new FtpsError("FTPS: the server sent a reply line longer than 8192 bytes"));
      this.lines.push(line);
    }
    if (this.buffer.length > MAX_LINE) this.fail(new FtpsError("FTPS: the server sent a reply line longer than 8192 bytes"));
    this.wake();
  }

  /** Bytes that arrived after the last whole line: none is allowed before a TLS upgrade. */
  get pending() {
    return this.buffer.length + this.lines.length;
  }

  fail(error: Error) {
    this.failed ??= error;
    this.wake();
  }

  private wake() {
    if (!this.waiting) return;
    const { resolve, reject } = this.waiting;
    if (this.lines.length) {
      this.waiting = null;
      resolve(this.lines.shift()!);
    } else if (this.failed) {
      this.waiting = null;
      reject(this.failed);
    }
  }

  private line(): Promise<string> {
    if (this.lines.length) return Promise.resolve(this.lines.shift()!);
    if (this.failed) return Promise.reject(this.failed);
    return new Promise((resolve, reject) => {
      // Only while a reply is due: an idle session between files isn't timed out here.
      const timer = setTimeout(() => this.fail(new FtpsError("FTPS: the server stopped answering")), this.timeoutMs);
      const done = () => clearTimeout(timer);
      this.waiting = {
        resolve: (line) => (done(), resolve(line)),
        reject: (error) => (done(), reject(error)),
      };
    });
  }

  async reply(): Promise<FtpReply> {
    const first = await this.line();
    const code = first.slice(0, 3);
    if (!digitsOnly(code) || (first.length > 3 && first[3] !== " " && first[3] !== "-")) {
      throw new FtpsError("FTPS: the server sent something that isn't an FTP reply");
    }
    const text = [first.slice(4)];
    if (first[3] === "-") {
      for (;;) {
        if (text.length > MAX_REPLY_LINES) throw new FtpsError("FTPS: the server sent a reply of more than 500 lines");
        const next = await this.line();
        if (next.startsWith(code) && next[3] === " ") {
          text.push(next.slice(4));
          break;
        }
        text.push(next);
      }
    }
    return { code: Number(code), text: text.join("\n") };
  }
}

/** The port in an EPSV reply, "(|||port|)" with any one delimiter. Null when the reply isn't that shape. */
export function epsvPort(text: string): number | null {
  const open = text.indexOf("(");
  if (open < 0) return null;
  const d = text[open + 1];
  if (d === undefined || d < "!" || d > "~" || isDigit(d) || text[open + 2] !== d || text[open + 3] !== d) return null;
  let i = open + 4;
  let digits = "";
  while (isDigit(text[i]) && digits.length < 6) digits += text[i++];
  if (text[i] !== d || text[i + 1] !== ")") return null;
  const port = digitsOnly(digits) ? Number(digits) : 0;
  return port >= 1 && port <= 65535 ? port : null;
}

/** The port in a PASV reply: the last two of the first six comma-separated numbers. The four before it, an address, are read and ignored. */
export function pasvPort(text: string): number | null {
  for (let start = 0; start < text.length; start++) {
    if (!isDigit(text[start]) || isDigit(text[start - 1])) continue;
    const numbers: number[] = [];
    let i = start;
    for (;;) {
      let digits = "";
      while (isDigit(text[i]) && digits.length < 4) digits += text[i++];
      if (!digits || isDigit(text[i])) break;
      numbers.push(Number(digits));
      if (numbers.length === 6 || text[i] !== ",") break;
      i++;
    }
    if (numbers.length === 6 && numbers.every((n) => n <= 255)) {
      const port = numbers[4]! * 256 + numbers[5]!;
      return port >= 1 ? port : null;
    }
  }
  return null;
}

/** MLSD's modify fact, YYYYMMDDHHMMSS and optional fractions, in UTC; whole seconds as ISO. */
export function mlsdTime(value: string): string | null {
  const dot = value.indexOf(".");
  const whole = dot < 0 ? value : value.slice(0, dot);
  if (whole.length !== 14 || !digitsOnly(whole) || (dot >= 0 && !digitsOnly(value.slice(dot + 1)))) return null;
  const n = (from: number, to: number) => Number(whole.slice(from, to));
  return isoUtc(n(0, 4), n(4, 6), n(6, 8), n(8, 10), n(10, 12), n(12, 14));
}

function isoUtc(year: number, month: number, day: number, hour: number, minute: number, second: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 60) return null;
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, Math.min(second, 59)));
  // Rolled over (Feb 30): not a real time.
  if (date.getUTCDate() !== day || year < 1970) return null;
  return date.toISOString();
}

/**
 * One MLSD line: facts, one space, the name. Files need a size and a time;
 * folders are kept; every other type (cdir, pdir, links such as
 * OS.unix=symlink) is left out.
 */
export function parseMlsdLine(line: string): RemoteFile | null {
  const space = line.indexOf(" ");
  if (space <= 0) return null;
  const name = line.slice(space + 1);
  if (!plainFileName(name)) return null;
  const facts = new Map<string, string>();
  for (const fact of line.slice(0, space).split(";")) {
    const eq = fact.indexOf("=");
    if (eq > 0) facts.set(fact.slice(0, eq).toLowerCase(), fact.slice(eq + 1));
  }
  const type = facts.get("type")?.toLowerCase();
  const modify = facts.get("modify");
  const modifiedAt = modify === undefined ? null : mlsdTime(modify);
  if (type === "dir") return { name, size: 0, modifiedAt: modifiedAt ?? new Date(0).toISOString(), folder: true };
  if (type !== "file") return null;
  const size = facts.get("size");
  if (size === undefined || !digitsOnly(size) || size.length > 15 || modifiedAt === null) return null;
  return { name, size: Number(size), modifiedAt };
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Splits off the first n tokens separated by spaces, and the rest after the spaces that follow them. */
function tokens(line: string, n: number): { parts: string[]; rest: string } | null {
  const parts: string[] = [];
  let i = 0;
  while (parts.length < n) {
    while (line[i] === " ") i++;
    const start = i;
    while (i < line.length && line[i] !== " ") i++;
    if (i === start) return null;
    parts.push(line.slice(start, i));
  }
  if (line[i] !== " ") return null;
  while (line[i] === " ") i++;
  return { parts, rest: line.slice(i) };
}

/** hh:mm, two digits each. */
function clock(value: string): [number, number] | null {
  if (value.length !== 5 || value[2] !== ":" || !digitsOnly(value.slice(0, 2)) || !digitsOnly(value.slice(3))) return null;
  return [Number(value.slice(0, 2)), Number(value.slice(3))];
}

/**
 * One LIST line, Unix ls -l style or the Windows (IIS) style, read
 * conservatively: only a line that is plainly a regular file with its size
 * and date, or a folder, is kept. Links, devices and anything shaped
 * otherwise are left out. LIST times carry no zone; they are taken as UTC,
 * and are used only to see that a file changed.
 */
export function parseListLine(line: string, now: Date): RemoteFile | null {
  const unix = tokens(line, 8);
  if (unix && unix.parts[0]!.length === 10) {
    const [mode, , , , size, mon, day, last] = unix.parts as [string, string, string, string, string, string, string, string];
    const kind = mode[0];
    if (kind !== "-" && kind !== "d") return null;
    const month = MONTHS.indexOf(mon.toLowerCase());
    if (month < 0 || !digitsOnly(day) || day.length > 2 || !digitsOnly(size) || size.length > 15) return null;
    let at: string | null;
    const hm = clock(last);
    if (hm) {
      // Recent files show a time and no year: this year, unless that is in the future.
      const year = now.getUTCFullYear();
      at = isoUtc(year, month + 1, Number(day), hm[0], hm[1], 0);
      if (at !== null && Date.parse(at) > now.getTime() + 86_400_000) at = isoUtc(year - 1, month + 1, Number(day), hm[0], hm[1], 0);
    } else if (last.length === 4 && digitsOnly(last)) at = isoUtc(Number(last), month + 1, Number(day), 0, 0, 0);
    else return null;
    if (at === null || !plainFileName(unix.rest)) return null;
    return kind === "d" ? { name: unix.rest, size: 0, modifiedAt: at, folder: true } : { name: unix.rest, size: Number(size), modifiedAt: at };
  }
  const dos = tokens(line, 3);
  if (!dos) return null;
  const [date, time, what] = dos.parts as [string, string, string];
  // MM-DD-YY or MM-DD-YYYY, then hh:mmAM or hh:mmPM.
  const ok = (date.length === 8 || date.length === 10) && date[2] === "-" && date[5] === "-";
  if (!ok || !digitsOnly(date.slice(0, 2)) || !digitsOnly(date.slice(3, 5)) || !digitsOnly(date.slice(6))) return null;
  const hm = time.length === 7 ? clock(time.slice(0, 5)) : null;
  const half = time.slice(5).toUpperCase();
  if (!hm || (half !== "AM" && half !== "PM") || hm[0] < 1 || hm[0] > 12) return null;
  const yy = Number(date.slice(6));
  const year = date.length === 10 ? yy : yy < 70 ? 2000 + yy : 1900 + yy;
  const at = isoUtc(year, Number(date.slice(0, 2)), Number(date.slice(3, 5)), (hm[0] % 12) + (half === "PM" ? 12 : 0), hm[1], 0);
  if (at === null || !plainFileName(dos.rest)) return null;
  if (what === "<DIR>") return { name: dos.rest, size: 0, modifiedAt: at, folder: true };
  if (!digitsOnly(what) || what.length > 15) return null;
  return { name: dos.rest, size: Number(what), modifiedAt: at };
}

/** A fingerprint as Node prints it (AB:CD:...) as 64 upper-case hex digits. */
const bareFingerprint = (value: string | undefined) => {
  let out = "";
  for (const c of value ?? "") if (c !== ":") out += c.toUpperCase();
  return out;
};

export interface FtpsSessionOptions {
  /** How long to wait for the connection, each reply and each read. 20 seconds unless set. */
  timeoutMs?: number;
  /** For LIST dates without a year. */
  now?: () => Date;
}

const described = (error: unknown) => {
  if (error instanceof SftpError) return error;
  const e = error as { code?: unknown; message?: unknown } | null;
  const code = typeof e?.code === "string" ? ` (${e.code})` : "";
  const message = typeof e?.message === "string" ? e.message : "unknown error";
  return new FtpsError(`FTPS: ${message.slice(0, 200)}${code}`);
};

/** Opens a read-only FTPS session: TLS, the certificate checked, signed in, the data channel protected. */
export async function ftpsSession(settings: FtpsServerSettings, options: FtpsSessionOptions = {}): Promise<SftpSession> {
  const server = checkFtpsServer(settings);
  const timeoutMs = options.timeoutMs ?? 20_000;
  const now = options.now ?? (() => new Date());
  const replies = new ReplyReader(timeoutMs);
  let control: Socket | TLSSocket | undefined;
  let lost: SftpError | null = null;

  const tlsOptions = (socket?: Socket): ConnectionOptions => ({
    ...(socket ? { socket } : { host: server.host, port: server.port }),
    ...(isIP(server.host) ? {} : { servername: server.host }),
    minVersion: "TLSv1.2",
    // Always verified by Node: the chain (to the system's CAs, or only to SFTP_EXPORTS_TLS_CA when set) and the host name.
    rejectUnauthorized: true,
    ...(server.ca !== undefined ? { ca: server.ca } : {}),
  });

  /** Resolves once the handshake is done and the certificate is the pinned one (or chains to a trusted CA). */
  const secured = (socket: TLSSocket) =>
    new Promise<TLSSocket>((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new FtpsError("FTPS: the TLS handshake timed out"));
      }, timeoutMs);
      const fail = (error: unknown) => {
        clearTimeout(timer);
        socket.destroy();
        reject(described(error));
      };
      socket.once("error", fail);
      socket.once("secureConnect", () => {
        clearTimeout(timer);
        socket.off("error", fail);
        if (!socket.authorized) {
          socket.destroy();
          return reject(new FtpsError("FTPS: the server's certificate isn't trusted"));
        }
        // The pin is checked on top of the verified chain, never instead of it.
        if (server.certSha256 !== undefined) {
          const presented = bareFingerprint(socket.getPeerCertificate().fingerprint256);
          if (presented !== server.certSha256) {
            socket.destroy();
            return reject(new FtpsCertificateError(presented));
          }
        }
        resolve(socket);
      });
    });

  const attach = (socket: Socket | TLSSocket) => {
    socket.on("data", (chunk: Buffer) => replies.push(chunk));
    socket.on("error", (error) => void (lost ??= described(error)));
    socket.on("close", () => {
      lost ??= new FtpsError("FTPS: the connection closed");
      replies.fail(lost);
    });
  };

  const send = (verb: string, arg?: string) => {
    const line = ftpCommand(verb, arg);
    if (lost) throw lost;
    control!.write(line);
  };
  /** Drops the control connection after a failure that may leave it out of step; later calls fail at once. */
  const abandon = (error: SftpError) => {
    lost ??= error;
    replies.fail(lost);
    control?.destroy();
    return error;
  };
  const command = async (verb: string, arg?: string) => {
    send(verb, arg);
    return replies.reply();
  };
  const expect = (reply: FtpReply, codes: number[], what: string) => {
    if (!codes.includes(reply.code)) throw new FtpsError(`FTPS: ${what}: the server answered ${shown(reply)}`);
    return reply;
  };

  try {
    if (server.implicit) {
      control = await secured(tlsConnect(tlsOptions()));
      attach(control);
    } else {
      const raw = netConnect({ host: server.host, port: server.port });
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          raw.destroy();
          reject(new FtpsError("FTPS: the server didn't answer in time"));
        }, timeoutMs);
        raw.once("connect", () => {
          clearTimeout(timer);
          resolve();
        });
        raw.once("error", (error) => {
          clearTimeout(timer);
          reject(described(error));
        });
      });
      const onData = (chunk: Buffer) => replies.push(chunk);
      const onClose = () => replies.fail(new FtpsError("FTPS: the connection closed"));
      raw.on("data", onData);
      raw.on("close", onClose);
      raw.on("error", () => undefined);
      control = raw;
      expect(await replies.reply(), [220], "the server's greeting");
      send("AUTH", "TLS");
      const auth = await replies.reply();
      if (auth.code !== 234) {
        throw new FtpsError(`FTPS: the server won't start TLS (AUTH TLS answered ${shown(auth)}). Plain FTP is never used: nothing was sent`);
      }
      // Anything the server sent after 234 and before the handshake could have been injected in clear text.
      if (replies.pending) throw new FtpsError("FTPS: the server sent more after agreeing to TLS");
      raw.off("data", onData);
      raw.off("close", onClose);
      control = await secured(tlsConnect(tlsOptions(raw)));
      attach(control);
    }
    if (server.implicit) expect(await replies.reply(), [220], "the server's greeting");

    const user = await command("USER", server.username);
    if (user.code === 331) {
      send("PASS", server.password);
      const pass = await replies.reply();
      // The text after PASS is never shown: some servers repeat what they were sent.
      if (pass.code !== 230 && pass.code !== 202) throw new FtpsError(`FTPS: the server turned down SFTP_EXPORTS_USERNAME and SFTP_EXPORTS_PASSWORD (${pass.code})`);
    } else if (user.code !== 230) {
      throw new FtpsError(`FTPS: the server turned down SFTP_EXPORTS_USERNAME (${user.code})`);
    }
    const pbsz = await command("PBSZ", "0");
    const prot = pbsz.code === 200 ? await command("PROT", "P") : pbsz;
    if (prot.code !== 200) {
      throw new FtpsError(`FTPS: the server won't protect the data channel (${prot === pbsz ? "PBSZ 0" : "PROT P"} answered ${shown(prot)}): files would cross in clear text, so nothing is read`);
    }
    expect(await command("TYPE", "I"), [200], "binary mode");
  } catch (error) {
    control?.destroy();
    throw described(error);
  }
  const open = control!;

  let epsv = true;
  let mlsd = true;
  let cwd: string | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  /** One command (and its transfer) at a time. */
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.then(run, run);
    queue = next.catch(() => undefined);
    return next;
  };

  async function enter(dir: string) {
    if (cwd === dir) return;
    cwd = null;
    expect(await command("CWD", dir), [250, 200], `can't open the folder ${JSON.stringify(dir.slice(0, 200))}`);
    cwd = dir;
  }

  /** The data port: EPSV, or PASV once EPSV is turned down. Always on the control connection's host. */
  async function passivePort(): Promise<number> {
    if (epsv) {
      const reply = await command("EPSV");
      if (reply.code === 229) {
        const port = epsvPort(reply.text);
        if (port === null) throw new FtpsError("FTPS: the EPSV reply has no port in it");
        return port;
      }
      if (reply.code < 500) throw new FtpsError(`FTPS: passive mode: the server answered ${shown(reply)}`);
      epsv = false;
    }
    const reply = expect(await command("PASV"), [227], "passive mode");
    const port = pasvPort(reply.text);
    if (port === null) throw new FtpsError("FTPS: the PASV reply has no port in it");
    return port;
  }

  /**
   * Runs one transfer command over a protected data connection. Returns
   * the server's reply instead when it turns the command down. maxBytes
   * stops a download just past the cap.
   */
  async function transfer(verb: "MLSD" | "LIST" | "RETR", arg: string | undefined, maxBytes: number, name: string): Promise<Buffer | FtpReply> {
    const port = await passivePort();
    // Offering the control connection's TLS session lets servers that insist on reuse (vsftpd) tie the two together.
    const session = "getSession" in open ? open.getSession() : undefined;
    const data = tlsConnect({ ...tlsOptions(), port, ...(session ? { session } : {}) });
    data.setTimeout(timeoutMs, () => data.destroy(new FtpsError("FTPS: the data connection stopped")));
    const chunks: Buffer[] = [];
    let total = 0;
    let tooLarge = false;
    const received = new Promise<void>((resolve, reject) => {
      data.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxBytes) {
          tooLarge = true;
          data.destroy();
          return resolve();
        }
        chunks.push(chunk);
      });
      data.once("end", () => resolve());
      data.once("close", () => resolve());
      data.once("error", (error) => reject(described(error)));
    });
    received.catch(() => undefined);
    let handshake: unknown = null;
    const ready = secured(data);
    ready.catch((error: unknown) => void (handshake = error));
    try {
      send(verb, arg);
      const first = await replies.reply();
      if (first.code !== 150 && first.code !== 125) {
        data.destroy();
        // A certificate turned down explains the server's answer better than its reply does.
        if (handshake !== null) throw handshake;
        return first;
      }
      await ready;
      await received;
      const done = await replies.reply();
      if (tooLarge) throw new SftpFileTooLargeError(name, maxBytes);
      if (done.code !== 226 && done.code !== 250) throw new FtpsError(`FTPS: ${verb} didn't finish: the server answered ${shown(done)}`);
      return Buffer.concat(chunks);
    } catch (error) {
      data.destroy();
      if (error instanceof SftpFileTooLargeError) throw error;
      // The control connection may be out of step now: later calls fail and the next sync starts afresh.
      throw abandon(described(error));
    }
  }

  async function list(dir: string): Promise<RemoteFile[]> {
    return serial(async () => {
      await enter(dir);
      if (mlsd) {
        const got = await transfer("MLSD", undefined, MAX_LISTING_BYTES, dir);
        if (Buffer.isBuffer(got)) return listingEntries(got, parseMlsdLine);
        // Not understood or not implemented: fall back to LIST for the rest of the session.
        if (got.code !== 500 && got.code !== 502 && got.code !== 504) throw new FtpsError(`FTPS: listing ${JSON.stringify(dir.slice(0, 200))}: the server answered ${shown(got)}`);
        mlsd = false;
      }
      const got = await transfer("LIST", undefined, MAX_LISTING_BYTES, dir);
      if (!Buffer.isBuffer(got)) throw new FtpsError(`FTPS: listing ${JSON.stringify(dir.slice(0, 200))}: the server answered ${shown(got)}`);
      const at = now();
      return listingEntries(got, (line) => parseListLine(line, at));
    });
  }

  async function read(dir: string, name: string, maxBytes: number): Promise<Uint8Array> {
    if (!plainFileName(name)) throw new FtpsError(`not a plain file name: ${JSON.stringify(name.slice(0, 80))}`);
    return serial(async () => {
      await enter(dir);
      const got = await transfer("RETR", name, maxBytes, name);
      if (!Buffer.isBuffer(got)) throw new FtpsError(`FTPS: can't download ${JSON.stringify(joinPath(dir, name).slice(0, 200))}: the server answered ${shown(got)}`);
      return new Uint8Array(got);
    });
  }

  function close() {
    if (!lost && !open.destroyed) open.write(ftpCommand("QUIT"));
    lost ??= new FtpsError("FTPS: the session is closed");
    open.end();
    setTimeout(() => open.destroy(), 1000).unref();
  }

  return { list, read, close };
}

/** A listing's entries, one per line, each name once (the first wins). */
export function listingEntries(data: Buffer, parse: (line: string) => RemoteFile | null): RemoteFile[] {
  const out: RemoteFile[] = [];
  const seen = new Set<string>();
  for (const raw of data.toString("utf8").split("\n")) {
    const entry = parse(raw.endsWith("\r") ? raw.slice(0, -1) : raw);
    if (entry && !seen.has(entry.name)) {
      seen.add(entry.name);
      out.push(entry);
    }
  }
  return out;
}
