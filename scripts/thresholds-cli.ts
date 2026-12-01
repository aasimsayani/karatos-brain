import { redact } from "./instance-monitor.js";
import { parseThresholdsArgs, renderThresholds, requestThresholds, THRESHOLDS_CLI_USAGE, ThresholdsCliError } from "./thresholds.js";

// npm run thresholds -- --url <https://instance-host> [--days 180] [--json]
// The key comes from INSTANCE_API_KEY. Read-only. See docs/thresholds.md.

const key = process.env.INSTANCE_API_KEY ?? "";
const say = (text: string) => process.stdout.write(redact(text, [key]));

async function main(): Promise<number> {
  const args = parseThresholdsArgs(process.argv.slice(2));
  const report = await requestThresholds(args, key);
  say(args.json ? `${JSON.stringify(report, null, 2)}\n` : renderThresholds(report));
  return 0;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    const message = error instanceof ThresholdsCliError ? error.message : "the suggestions couldn't be read";
    process.stderr.write(redact(`thresholds: ${message}\n\n${THRESHOLDS_CLI_USAGE}\n`, [key]));
    process.exit(2);
  },
);
