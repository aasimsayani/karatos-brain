import { X509Certificate } from "node:crypto";

/**
 * The settings an SFTP export pickup is made from, checked before anything
 * connects. Errors name the setting and never repeat a value: a password or
 * key pasted into the wrong setting must not reach a log.
 */

export class SftpConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SftpConfigError";
  }
}

export interface SftpServerSettings {
  /** SFTP_EXPORTS_HOST: a host name or IP address, without a scheme or port. */
  host: string;
  /** SFTP_EXPORTS_PORT. 22 unless set. */
  port?: number;
  /** SFTP_EXPORTS_USERNAME. */
  username: string;
  /** SFTP_EXPORTS_HOST_KEY_SHA256: the server's host key fingerprint as OpenSSH prints it, SHA256:<43 characters>. */
  hostKeySha256: string;
  /** SFTP_EXPORTS_PRIVATE_KEY: an OpenSSH or PEM private key. Takes precedence over the password. */
  privateKey?: string;
  /** SFTP_EXPORTS_KEY_PASSPHRASE, when the private key is encrypted. */
  passphrase?: string;
  /** SFTP_EXPORTS_PASSWORD, when the server takes no key. */
  password?: string;
}

/** A DNS name or an IPv4 address; IPv6 in brackets is not taken, to keep host and port apart. */
const HOST = /^(?=.{1,253}$)([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const USERNAME = /^[A-Za-z0-9._@-]{1,64}$/;
/** OpenSSH's form: SHA256: then the unpadded base64 of 32 bytes. */
export const HOST_KEY_SHA256 = /^SHA256:[A-Za-z0-9+/]{43}$/;
const PRIVATE_KEY = /^-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+-----END [A-Z ]*PRIVATE KEY-----\s*$/;
const BASE64 = /^[A-Za-z0-9+/=\s]{100,20000}$/;

/** A private key as PEM, or base64 of the PEM on one line (as hosts that keep one-line secrets need). */
export function sftpPrivateKey(value: string): string {
  const trimmed = value.trim();
  if (PRIVATE_KEY.test(trimmed)) return trimmed;
  if (BASE64.test(trimmed)) {
    const decoded = Buffer.from(trimmed.replace(/\s+/g, ""), "base64").toString("utf8").trim();
    if (PRIVATE_KEY.test(decoded)) return decoded;
  }
  throw new SftpConfigError("SFTP_EXPORTS_PRIVATE_KEY is not a private key: paste the whole key, from -----BEGIN to -----END, or that text base64-encoded on one line");
}

/** Checks the server settings and returns them in the form the session uses. */
export function checkSftpServer(settings: SftpServerSettings): Required<Pick<SftpServerSettings, "host" | "port" | "username" | "hostKeySha256">> & Pick<SftpServerSettings, "privateKey" | "passphrase" | "password"> {
  const host = settings.host.trim();
  if (!HOST.test(host)) throw new SftpConfigError("SFTP_EXPORTS_HOST must be a host name or IP address, such as sftp.example.test, with no sftp:// and no port");
  const port = settings.port ?? 22;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new SftpConfigError("SFTP_EXPORTS_PORT must be a whole number from 1 to 65535");
  const username = settings.username.trim();
  if (!USERNAME.test(username)) throw new SftpConfigError("SFTP_EXPORTS_USERNAME must be 1 to 64 letters, digits, dots, dashes, underscores or @");
  const hostKeySha256 = settings.hostKeySha256.trim();
  if (!HOST_KEY_SHA256.test(hostKeySha256)) {
    throw new SftpConfigError("SFTP_EXPORTS_HOST_KEY_SHA256 must be the server's host key fingerprint as ssh-keyscan and ssh-keygen -lf print it: SHA256: and 43 characters");
  }
  const privateKey = settings.privateKey?.trim() ? sftpPrivateKey(settings.privateKey) : undefined;
  const password = settings.password?.length ? settings.password : undefined;
  if (privateKey === undefined && password === undefined) throw new SftpConfigError("set SFTP_EXPORTS_PRIVATE_KEY (preferred) or SFTP_EXPORTS_PASSWORD");
  return {
    host,
    port,
    username,
    hostKeySha256,
    ...(privateKey !== undefined ? { privateKey } : {}),
    ...(privateKey !== undefined && settings.passphrase?.length ? { passphrase: settings.passphrase } : {}),
    ...(privateKey === undefined && password !== undefined ? { password } : {}),
  };
}

/** SFTP_EXPORTS_DIR: an absolute path on the server, with no .. parts and no control characters. */
export function checkSftpDirectory(value: string): string {
  const dir = value.trim();
  const ok = dir.startsWith("/") && dir.length <= 1024 && !/[\x00-\x1f\x7f\\]/.test(dir) && !dir.split("/").some((part) => part === "." || part === "..");
  if (!ok) throw new SftpConfigError("SFTP_EXPORTS_DIR must be the folder's full path on the server, such as /exports, starting with / and without . or .. parts");
  let end = dir.length;
  while (end > 1 && dir[end - 1] === "/") end--;
  return dir.slice(0, end);
}

/**
 * SFTP_EXPORTS_PATTERN as a matcher for file names: * is any run of
 * characters and ? one character, matched against the whole name, case
 * sensitive as SFTP servers are. No slashes: it is matched against a file's
 * own name, never the folders it is in.
 */
export function sftpGlob(pattern: string): (name: string) => boolean {
  const glob = pattern.trim();
  if (glob === "" || glob.length > 200 || /[/\\\x00-\x1f\x7f]/.test(glob)) {
    throw new SftpConfigError("SFTP_EXPORTS_PATTERN must be a file name pattern such as *.csv or sales_????.csv, without slashes");
  }
  const source = [...glob].map((c) => (c === "*" ? ".*" : c === "?" ? "." : c.replace(/[.+^${}()|[\]\\]/g, "\\$&"))).join("");
  const regex = new RegExp(`^${source}$`, "s");
  return (name) => regex.test(name);
}

/** How the pickup reaches the server: SFTP over SSH, or FTP inside TLS, explicit (AUTH TLS) or implicit (TLS from the first byte). */
export type ExportProtocol = "sftp" | "ftps" | "ftps_implicit";
export const EXPORT_PROTOCOLS: readonly ExportProtocol[] = ["sftp", "ftps", "ftps_implicit"];

/** SFTP_EXPORTS_PROTOCOL, sftp unless set. Plain FTP is named and turned down, never taken as a typo. */
export function exportProtocol(value: string | undefined): ExportProtocol {
  const protocol = (value ?? "").trim().toLowerCase();
  if (protocol === "") return "sftp";
  if (protocol === "ftp") {
    throw new SftpConfigError("SFTP_EXPORTS_PROTOCOL can't be ftp: plain FTP sends the password and every file in clear text. Use sftp, ftps (explicit TLS) or ftps_implicit");
  }
  const found = EXPORT_PROTOCOLS.find((p) => p === protocol);
  if (!found) throw new SftpConfigError("SFTP_EXPORTS_PROTOCOL must be sftp, ftps or ftps_implicit");
  return found;
}

export interface FtpsServerSettings {
  /** SFTP_EXPORTS_HOST. */
  host: string;
  /** SFTP_EXPORTS_PORT. 21 for explicit TLS and 990 for implicit unless set. */
  port?: number;
  /** SFTP_EXPORTS_USERNAME. */
  username: string;
  /** SFTP_EXPORTS_PASSWORD: FTP signs in with a password only. */
  password: string;
  /** TLS from the first byte (port 990) rather than AUTH TLS on a plain connection. */
  implicit?: boolean;
  /**
   * SFTP_EXPORTS_TLS_CA: the PEM of the server's self-signed certificate or
   * of the private CA that issued it, trusted in place of the system's CAs.
   * Unset, the certificate must chain to a CA the system trusts. Either way
   * it must name the host, and Node verifies both.
   */
  ca?: string;
  /**
   * SFTP_EXPORTS_TLS_CERT_SHA256: the server certificate's SHA-256
   * fingerprint, an extra check after the verified handshake on every
   * connection, so a certificate replaced under the same CA is noticed.
   */
  certSha256?: string;
}

export interface CheckedFtpsServer {
  host: string;
  port: number;
  username: string;
  password: string;
  implicit: boolean;
  /** The trusted certificates as PEM, when set. */
  ca?: string;
  /** 64 upper-case hex digits, when pinned. */
  certSha256?: string;
}

const BEGIN_CERT = "-----BEGIN CERTIFICATE-----";
const END_CERT = "-----END CERTIFICATE-----";

/**
 * SFTP_EXPORTS_TLS_CA as PEM: one or more certificates, as is or base64 of
 * that text on one line. Each certificate is parsed, so a truncated paste
 * stops the setup. Read with indexOf, not a regular expression.
 */
export function tlsCaCertificates(value: string): string {
  const fail = () => new SftpConfigError("SFTP_EXPORTS_TLS_CA must be the server's certificate, or its CA's, as PEM from -----BEGIN CERTIFICATE----- to -----END CERTIFICATE-----, or that text base64-encoded on one line");
  let pem = value.trim();
  if (pem.length > 65536) throw fail();
  if (!pem.startsWith(BEGIN_CERT)) {
    pem = Buffer.from(pem, "base64").toString("utf8").trim();
    if (!pem.startsWith(BEGIN_CERT)) throw fail();
  }
  const certificates: string[] = [];
  let at = 0;
  while (at < pem.length) {
    const begin = pem.indexOf(BEGIN_CERT, at);
    if (begin < 0 || pem.slice(at, begin).trim() !== "") throw fail();
    const end = pem.indexOf(END_CERT, begin);
    if (end < 0) throw fail();
    const one = pem.slice(begin, end + END_CERT.length);
    try {
      new X509Certificate(one);
    } catch {
      throw fail();
    }
    certificates.push(one);
    at = end + END_CERT.length;
  }
  return `${certificates.join("\n")}\n`;
}

const HEX = "0123456789ABCDEF";

/**
 * A certificate's SHA-256 fingerprint as openssl and browsers print it,
 * 32 hex pairs split by colons, or the 64 hex digits run together; returned
 * as 64 upper-case hex digits. Read with a loop, not a regular expression.
 */
export function certificateFingerprint(value: string): string {
  const raw = value.trim().toUpperCase();
  const fail = () => new SftpConfigError("SFTP_EXPORTS_TLS_CERT_SHA256 must be the certificate's SHA-256 fingerprint: 64 hex digits, in pairs split by colons or run together");
  let hex = "";
  if (raw.length === 95) {
    for (let i = 0; i < raw.length; i++) {
      const c = raw[i]!;
      if (i % 3 === 2) {
        if (c !== ":") throw fail();
      } else hex += c;
    }
  } else if (raw.length === 64) hex = raw;
  else throw fail();
  for (const c of hex) if (!HEX.includes(c)) throw fail();
  return hex;
}

const hasLineBreak = (value: string) => {
  for (const c of value) if (c === "\r" || c === "\n" || c === "\0") return true;
  return false;
};

/** Checks the FTPS settings and returns them in the form the session uses. */
export function checkFtpsServer(settings: FtpsServerSettings): CheckedFtpsServer {
  const host = settings.host.trim();
  if (!HOST.test(host)) throw new SftpConfigError("SFTP_EXPORTS_HOST must be a host name or IP address, such as ftp.example.test, with no ftps:// and no port");
  const implicit = settings.implicit === true;
  const port = settings.port ?? (implicit ? 990 : 21);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new SftpConfigError("SFTP_EXPORTS_PORT must be a whole number from 1 to 65535");
  const username = settings.username.trim();
  if (!USERNAME.test(username)) throw new SftpConfigError("SFTP_EXPORTS_USERNAME must be 1 to 64 letters, digits, dots, dashes, underscores or @");
  if (!settings.password?.length) throw new SftpConfigError("set SFTP_EXPORTS_PASSWORD: FTPS signs in with a password");
  if (settings.password.length > 512 || hasLineBreak(settings.password)) throw new SftpConfigError("SFTP_EXPORTS_PASSWORD must be one line of at most 512 characters");
  const ca = settings.ca?.trim() ? tlsCaCertificates(settings.ca) : undefined;
  const certSha256 = settings.certSha256?.trim() ? certificateFingerprint(settings.certSha256) : undefined;
  return { host, port, username, password: settings.password, implicit, ...(ca !== undefined ? { ca } : {}), ...(certSha256 !== undefined ? { certSha256 } : {}) };
}

/** How deep SFTP_EXPORTS_RECURSIVE goes: folders up to this many levels below SFTP_EXPORTS_DIR are listed. */
export const SFTP_MAX_FOLDER_DEPTH = 3;
/** The most folders one sync lists, SFTP_EXPORTS_DIR included. */
export const SFTP_MAX_FOLDERS = 200;

/** SFTP_EXPORTS_RECURSIVE: true or false, false unless set. */
export function recursiveSetting(value: string | undefined): boolean {
  const v = (value ?? "").trim().toLowerCase();
  if (v === "" || v === "false" || v === "no" || v === "0") return false;
  if (v === "true" || v === "yes" || v === "1") return true;
  throw new SftpConfigError("SFTP_EXPORTS_RECURSIVE must be true or false");
}
