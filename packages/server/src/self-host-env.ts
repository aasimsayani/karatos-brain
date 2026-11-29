import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { writeSelfHostEnv } from "./self-host.js";

// node packages/server/dist/self-host-env.js <dir> [--name "Store Name"] [--org store-id]
// Run by scripts/install.sh inside the image, with <dir> mounted from deploy/self-hosted. Prints names, never values.
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    name: { type: "string", default: "My Jewelry Store" },
    org: { type: "string", default: "my-jewelry-store" },
  },
});

try {
  writeSelfHostEnv({
    dir: positionals[0] ?? "/self-host",
    manifestPath: fileURLToPath(new URL("../../../secrets/manifest.json", import.meta.url)),
    docsDir: fileURLToPath(new URL("../../../docs", import.meta.url)),
    instanceName: values.name,
    organizationId: values.org,
    randomBytes,
    now: new Date(),
    log: (line) => console.log(line),
  });
} catch (error) {
  console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
