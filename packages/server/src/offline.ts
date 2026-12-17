import net from "node:net";

/**
 * Offline mode (OFFLINE_MODE=true): an instance that keeps every byte of the business's data on the machine it runs
 * on. It reads only from folders on that machine, never calls a vendor, a model or Slack, and refuses to start when a
 * setting would make it. On top of that, every outbound connection the process opens is checked, and anything that
 * isn't this machine or its private network is turned down before a DNS lookup is made. The self-hosted installer's
 * --offline flag adds the network half: the instance's container sits on a Docker network with no route out.
 * See docs/deployment/offline.md.
 */

/**
 * Integrations that only read files from a folder on this machine. Each was checked to open no network connection:
 * no fetch, no HTTP client and no vendor host in its connector.
 */
export const LOCAL_FILE_INTEGRATIONS = [
  "bank_statements",
  "chase",
  "edi_x12",
  "fincen_8300",
  "inventory_pos",
  "piro",
  "refiner_statements",
  "rfid_counts",
  "supplier_invoices",
  "watchsearch",
] as const;

const isSet = (value: string | undefined) => value !== undefined && value.trim() !== "";

/**
 * True for a host this machine or its private network answers: localhost, loopback and private addresses, and
 * single-label names such as a Docker Compose service (`postgres`). A dotted name could be anywhere, so it is
 * never let through, even one that resolves to a private address: checking would take the DNS lookup offline mode
 * exists to avoid.
 */
export function isLocalHost(host: string): boolean {
  let h = host.trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (h === "") return false;
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  const version = net.isIP(h);
  if (version === 4) {
    const [a, b] = h.split(".").map(Number) as [number, number];
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  if (version === 6) {
    if (h === "::1") return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h);
    if (mapped) return isLocalHost(mapped[1]!);
    return /^f[cd][0-9a-f]{2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h);
  }
  // A single label: a container or service name on the private network. Never a dotted public name.
  return /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(h);
}

/**
 * What stops an instance from starting in offline mode: each setting that would send data off this machine, by
 * name, never its value. Empty when OFFLINE_MODE is off or nothing is wrong.
 */
export function offlineProblems(env: Record<string, string | undefined>): string[] {
  if ((env.OFFLINE_MODE ?? "").trim() !== "true") return [];
  const problems: string[] = [];
  const local: readonly string[] = LOCAL_FILE_INTEGRATIONS;
  const enabled = (env.ENABLED_INTEGRATIONS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const remote = enabled.filter((id) => !local.includes(id));
  if (remote.length) {
    problems.push(`ENABLED_INTEGRATIONS: ${remote.join(", ")} ${remote.length === 1 ? "reaches its vendor" : "reach their vendors"} over the internet; offline mode reads only ${LOCAL_FILE_INTEGRATIONS.join(", ")}`);
  }
  if ((env.CLAUDE_REASONER ?? "").trim() === "on") problems.push("CLAUDE_REASONER: on sends a summary to Anthropic; set it to off");
  for (const name of ["ANTHROPIC_API_KEY", "BRIEF_WEBHOOK_URL", "PUBLIC_BASE_URL", "ENABLED_WRITES", "SLACK_BOT_TOKEN", "SLACK_COMMAND_SIGNING_SECRET"]) {
    if (isSet(env[name])) problems.push(`${name}: must be empty in offline mode`);
  }
  const content = (env.FILE_CONTENT_FETCH ?? "").trim();
  if (content !== "" && content !== "off") problems.push("FILE_CONTENT_FETCH: must be off in offline mode");
  const slackAgents = Object.keys(env).filter((k) => k.startsWith("SLACK_AGENT_") && isSet(env[k]));
  if (slackAgents.length) problems.push(`${slackAgents.sort()[0]}: Slack agents must be empty in offline mode`);
  const db = env.SUPABASE_DB_URL;
  if (isSet(db)) {
    let host = "";
    try {
      host = new URL(db!).hostname;
    } catch {
      // The config schema names a malformed address on its own.
    }
    if (host && !isLocalHost(host)) problems.push("SUPABASE_DB_URL: the database must run on this machine in offline mode, not a hosted one");
  }
  return problems;
}

export class OfflineEgressError extends Error {
  readonly code = "EOFFLINE";
  constructor(readonly host: string) {
    super(`offline mode: a connection to ${host} was turned down; this instance only talks to this machine`);
    this.name = "OfflineEgressError";
  }
}

/** The host a Socket#connect call is aimed at, or null for a local (Unix socket or named pipe) path. */
function connectHost(args: unknown[]): string | null {
  let first = args[0];
  // net.connect() hands Socket#connect its arguments already normalized, as one array.
  if (Array.isArray(first)) first = first[0];
  if (first && typeof first === "object") {
    const options = first as { path?: unknown; host?: unknown };
    if (typeof options.path === "string") return null;
    return typeof options.host === "string" && options.host !== "" ? options.host : "localhost";
  }
  if (typeof first === "string" && !/^\d+$/.test(first)) return null; // a path
  return typeof args[1] === "string" && args[1] !== "" ? args[1] : "localhost";
}

let installed: (() => void) | null = null;

/**
 * Turns down every outbound connection this process opens to anything but this machine and its private network:
 * TCP and TLS sockets (which pg, http, https, undici's fetch and ssh2 all open through net.Socket) and fetch itself.
 * The connection fails with OfflineEgressError before any DNS lookup. Returns a function that takes it off again,
 * for tests. Installing twice is a no-op.
 */
export function installEgressGuard(log: (line: string) => void = (line) => console.error(line)): () => void {
  if (installed) return installed;
  const socketConnect = net.Socket.prototype.connect;
  const originalFetch = globalThis.fetch;
  const blocked = (host: string) => {
    log(`offline mode: blocked an outbound connection to ${host}`);
    return new OfflineEgressError(host);
  };
  net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
    const host = connectHost(args);
    if (host !== null && !isLocalHost(host)) {
      const error = blocked(host);
      process.nextTick(() => this.destroy(error));
      return this;
    }
    return (socketConnect as (...a: unknown[]) => net.Socket).apply(this, args);
  } as typeof socketConnect;
  if (typeof originalFetch === "function") {
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      let host = "";
      try {
        host = new URL(url).hostname;
      } catch {
        // Let fetch name the bad address itself.
      }
      if (host && !isLocalHost(host)) throw blocked(host);
      return originalFetch(input, init);
    }) as typeof fetch;
  }
  installed = () => {
    net.Socket.prototype.connect = socketConnect;
    globalThis.fetch = originalFetch;
    installed = null;
  };
  return installed;
}
