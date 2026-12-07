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
 * sensitive as SFTP servers are. No slashes: only the folder itself is read.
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
