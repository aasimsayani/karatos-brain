import { redact } from "./instance-monitor.js";
import { parseReadinessArgs, READINESS_CLI_USAGE, ReadinessCliError, readinessExitCode, renderReadiness, requestReadiness } from "./readiness.js";

// npm run readiness -- --url <https://instance-host> [--json]
// The key comes from INSTANCE_API_KEY. Read-only. See docs/deployment/instances.md#going-live.

const key = process.env.INSTANCE_API_KEY ?? "";
const say = (text: string) => process.stdout.write(redact(text, [key]));

async function main(): Promise<number> {
  const args = parseReadinessArgs(process.argv.slice(2));
  const report = await requestReadiness(args, key);
  say(args.json ? `${JSON.stringify(report, null, 2)}\n` : renderReadiness(report));
  return readinessExitCode(report);
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    const message = error instanceof ReadinessCliError ? error.message : "the report couldn't be read";
    process.stderr.write(redact(`readiness: ${message}\n\n${READINESS_CLI_USAGE}\n`, [key]));
    process.exit(2);
  },
);
