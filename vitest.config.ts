import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const src = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  test: {
    // Each Postgres test boots an embedded database, which takes a few seconds.
    testTimeout: 30_000,
    coverage: {
      provider: "v8",
      include: ["packages/*/src/**/*.ts"],
      // Process entry points: exercised by the Docker smoke test, not unit tests.
      exclude: ["packages/server/src/main.ts", "packages/server/src/self-host-env.ts", "packages/server/src/backup-record.ts", "packages/demo/src/main.ts", "packages/*/src/index.ts"],
      thresholds: { lines: 90, functions: 90, branches: 85, statements: 90 },
    },
  },
  resolve: {
    // Test workspace packages from source so no build step is needed first.
    alias: {
      "@karatos/core": src("./packages/core/src/index.ts"),
      "@karatos/store-postgres": src("./packages/store-postgres/src/index.ts"),
      "@karatos/retail": src("./packages/retail/src/index.ts"),
      "@karatos/manufacturing": src("./packages/manufacturing/src/index.ts"),
      "@karatos/connector-testkit": src("./packages/testkit/src/index.ts"),
      "@karatos/connectors": src("./packages/connectors/src/index.ts"),
      "@karatos/server": src("./packages/server/src/index.ts"),
    },
  },
});
