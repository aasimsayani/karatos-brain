import net from "node:net";

/**
 * The offline stack's front door. In offline mode the instance sits on a Docker network with no route out, and Docker
 * publishes no port from such a network, so this small forwarder sits on both it and an ordinary one: it takes
 * connections on the published port (127.0.0.1 only by default) and pipes each to the instance. It only listens.
 * It never opens a connection anywhere but GATEWAY_TARGET, and it holds no keys and no data.
 * See docs/deployment/offline.md.
 */
export function parseTarget(value: string | undefined): { host: string; port: number } {
  const match = /^([a-z0-9][a-z0-9.-]*):(\d{1,5})$/i.exec((value ?? "").trim());
  const port = match ? Number(match[2]) : 0;
  if (!match || port < 1 || port > 65535) throw new Error("GATEWAY_TARGET must be host:port, such as instance:8080");
  return { host: match[1]!, port };
}

export function createGateway(target: { host: string; port: number }): net.Server {
  return net.createServer((client) => {
    const upstream = net.connect(target.port, target.host);
    client.pipe(upstream).pipe(client);
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
  });
}

/* c8 ignore start */
if (import.meta.url === `file://${process.argv[1]}`) {
  const target = parseTarget(process.env.GATEWAY_TARGET);
  const port = Number(process.env.GATEWAY_PORT ?? 8080);
  createGateway(target).listen(port, "0.0.0.0", () => console.log(`offline gateway: :${port} -> ${target.host}:${target.port}`));
}
/* c8 ignore stop */
