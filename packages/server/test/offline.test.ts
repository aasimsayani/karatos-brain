import http from "node:http";
import https from "node:https";
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import pg from "pg";
import { loadInstanceConfig } from "../src/config.js";
import { createGateway, parseTarget } from "../src/offline-gateway.js";
import { installEgressGuard, isLocalHost, LOCAL_FILE_INTEGRATIONS, offlineProblems, OfflineEgressError } from "../src/offline.js";

const valid = {
  INSTANCE_NAME: "Example Jewelers",
  ORGANIZATION_ID: "example-jewelers",
  INSTANCE_API_KEY: "a".repeat(64),
  SUPABASE_DB_URL: "postgresql://brain:pass@postgres:5432/brain",
  OFFLINE_MODE: "true",
};

describe("isLocalHost", () => {
  it.each(["localhost", "LOCALHOST", "db.localhost", "127.0.0.1", "127.5.6.7", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.10", "169.254.1.1", "::1", "[::1]", "fd12:3456::1", "fe80::1", "::ffff:10.0.0.1", "postgres", "instance", "ollama"])(
    "%s is local",
    (host) => expect(isLocalHost(host)).toBe(true),
  );
  it.each(["", "example.com", "api.anthropic.com", "db.abc.supabase.co", "8.8.8.8", "172.32.0.1", "172.15.0.1", "192.169.0.1", "2001:4860:4860::8888", "::ffff:8.8.8.8", "host.docker.internal", "postgres.", "-bad"])(
    "%s is not local",
    (host) => expect(isLocalHost(host)).toBe(false),
  );
});

describe("offlineProblems", () => {
  it("says nothing when offline mode is off", () => {
    expect(offlineProblems({ ENABLED_INTEGRATIONS: "shopify", CLAUDE_REASONER: "on" })).toEqual([]);
    expect(offlineProblems({ OFFLINE_MODE: "false", ENABLED_INTEGRATIONS: "shopify" })).toEqual([]);
  });

  it("accepts every local file integration and a database on this machine", () => {
    expect(offlineProblems({ ...valid, ENABLED_INTEGRATIONS: LOCAL_FILE_INTEGRATIONS.join(","), FILE_CONTENT_FETCH: "off", CLAUDE_REASONER: "off" })).toEqual([]);
    expect(offlineProblems({ ...valid, SUPABASE_DB_URL: "postgres://u:p@127.0.0.1:5432/db" })).toEqual([]);
  });

  it("names each setting that would send data out, never its value", () => {
    const problems = offlineProblems({
      ...valid,
      ENABLED_INTEGRATIONS: "bank_statements, quickbooks,stripe",
      CLAUDE_REASONER: "on",
      ANTHROPIC_API_KEY: "sk-ant-secret-value",
      BRIEF_WEBHOOK_URL: "https://hooks.example.com/x",
      PUBLIC_BASE_URL: "https://brain.example.com",
      ENABLED_WRITES: "shopify:*",
      SLACK_BOT_TOKEN: "xoxb-secret",
      SLACK_COMMAND_SIGNING_SECRET: "f".repeat(32),
      SLACK_AGENT_OPS_APP_ID: "A123",
      FILE_CONTENT_FETCH: "dropbox",
      SUPABASE_DB_URL: "postgresql://u:pass@db.abc.supabase.co:5432/postgres",
    });
    const text = problems.join("\n");
    for (const name of ["quickbooks, stripe reach their vendors", "CLAUDE_REASONER", "ANTHROPIC_API_KEY", "BRIEF_WEBHOOK_URL", "PUBLIC_BASE_URL", "ENABLED_WRITES", "SLACK_BOT_TOKEN", "SLACK_COMMAND_SIGNING_SECRET", "SLACK_AGENT_OPS_APP_ID", "FILE_CONTENT_FETCH", "SUPABASE_DB_URL"]) {
      expect(text).toContain(name);
    }
    for (const value of ["sk-ant", "xoxb", "pass@", "hooks.example.com", "supabase.co"]) expect(text).not.toContain(value);
    expect(offlineProblems({ ...valid, ENABLED_INTEGRATIONS: "plaid" })[0]).toContain("plaid reaches its vendor");
  });

  it("leaves a malformed database address to the schema", () => {
    expect(offlineProblems({ ...valid, SUPABASE_DB_URL: "postgres-not-a-url" })).toEqual([]);
  });
});

describe("offline mode in the instance config", () => {
  it("is off by default and on with OFFLINE_MODE=true", () => {
    const { OFFLINE_MODE: _, ...online } = valid;
    expect(loadInstanceConfig(online).OFFLINE_MODE).toBe(false);
    expect(loadInstanceConfig({ ...valid, ENABLED_INTEGRATIONS: "bank_statements" }).OFFLINE_MODE).toBe(true);
  });

  it("refuses to start when a setting would send data out", () => {
    expect(() => loadInstanceConfig({ ...valid, ENABLED_INTEGRATIONS: "bank_statements,shopify" })).toThrow(/offline mode: ENABLED_INTEGRATIONS: shopify/);
    expect(() => loadInstanceConfig({ ...valid, CLAUDE_REASONER: "on" })).toThrow(/CLAUDE_REASONER/);
    expect(() => loadInstanceConfig({ ...valid, OFFLINE_MODE: "yes" })).toThrow(/OFFLINE_MODE/);
  });
});

describe("installEgressGuard", () => {
  let remove: (() => void) | null = null;
  const lines: string[] = [];
  afterEach(() => {
    remove?.();
    remove = null;
    lines.length = 0;
  });
  const guard = () => (remove = installEgressGuard((line) => lines.push(line)));

  const failure = (start: (done: (error: unknown) => void) => void) => new Promise<unknown>((resolve) => start(resolve));

  it("turns down fetch to a public host before any lookup", async () => {
    guard();
    await expect(fetch("https://api.anthropic.com/v1/messages")).rejects.toBeInstanceOf(OfflineEgressError);
    await expect(fetch(new URL("https://example.com/"))).rejects.toThrow("offline mode: a connection to example.com was turned down");
    await expect(fetch(new Request("https://hooks.slack.com/x"))).rejects.toThrow("a connection to hooks.slack.com was turned down");
    expect(lines).toEqual([
      "offline mode: blocked an outbound connection to api.anthropic.com",
      "offline mode: blocked an outbound connection to example.com",
      "offline mode: blocked an outbound connection to hooks.slack.com",
    ]);
  });

  it("turns down raw TCP, http and https sockets to public hosts", async () => {
    guard();
    const tcp = await failure((done) => net.connect(443, "1.1.1.1").on("error", done));
    expect(tcp).toBeInstanceOf(OfflineEgressError);
    const tcpOptions = await failure((done) => net.connect({ host: "example.org", port: 80 }).on("error", done));
    expect((tcpOptions as OfflineEgressError).host).toBe("example.org");
    const viaHttp = await failure((done) => http.get("http://example.net/").on("error", done));
    expect(viaHttp).toBeInstanceOf(OfflineEgressError);
    const viaHttps = await failure((done) => https.get("https://registry.npmjs.org/").on("error", done));
    expect((viaHttps as OfflineEgressError).code).toBe("EOFFLINE");
    const database = new pg.Client({ connectionString: "postgresql://u:p@db.abc.supabase.co:5432/postgres" });
    await expect(database.connect()).rejects.toBeInstanceOf(OfflineEgressError);
  });

  it("lets connections on this machine through, fetch and the gateway included", async () => {
    guard();
    const server = http.createServer((_, res) => res.end("ok"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    const gateway = createGateway({ host: "127.0.0.1", port });
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    try {
      expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("ok");
      expect(await (await fetch(`http://localhost:${port}/`)).text()).toBe("ok");
      const through = (gateway.address() as net.AddressInfo).port;
      expect(await (await fetch(`http://127.0.0.1:${through}/`)).text()).toBe("ok");
      expect(lines).toEqual([]);
    } finally {
      gateway.close();
      server.close();
    }
  });

  it("is installed once and comes off cleanly", async () => {
    const first = guard();
    expect(installEgressGuard()).toBe(first);
    first();
    remove = null;
    // With the guard off, a public host reaches DNS again rather than being turned down here.
    const error = await failure((done) => net.connect({ host: "example.invalid", port: 80 }).on("error", done));
    expect(error).not.toBeInstanceOf(OfflineEgressError);
  });

  it("closes the client when the gateway's target is down", async () => {
    const gateway = createGateway({ host: "127.0.0.1", port: 1 });
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    try {
      const closed = await new Promise<boolean>((resolve) => {
        const socket = net.connect((gateway.address() as net.AddressInfo).port, "127.0.0.1");
        socket.on("close", () => resolve(true));
        socket.on("error", () => undefined);
      });
      expect(closed).toBe(true);
    } finally {
      gateway.close();
    }
  });
});

describe("parseTarget", () => {
  it("reads host:port and turns down anything else", () => {
    expect(parseTarget("instance:8080")).toEqual({ host: "instance", port: 8080 });
    for (const bad of [undefined, "", "instance", "instance:0", "instance:70000", "http://instance:8080"]) expect(() => parseTarget(bad)).toThrow(/GATEWAY_TARGET/);
  });
});
