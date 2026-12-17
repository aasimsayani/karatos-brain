import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderStackReport } from "../packages/core/src/index.js";
import { ASSESS_USAGE, AssessCliError, fetchStorefront, parseAssessArgs, renderInstanceEnv, runAssessment, settingsMap, splitSystems } from "./assess.js";

// npm run assess -- --systems "Shopify, Square" [--url https://store.example] [--out folder]
// Reads only what it's given and one public page. See docs/stack-assessment.md.

/** Department display names, once the workspace packages are built; ids otherwise. */
async function departmentNames(): Promise<Map<string, string>> {
  try {
    const { INSTANCE_DEPARTMENTS } = await import("../packages/server/src/brain.js");
    return new Map(INSTANCE_DEPARTMENTS.map((d: { id: string; name: string }) => [d.id, d.name]));
  } catch {
    return new Map();
  }
}

async function main(): Promise<void> {
  const args = parseAssessArgs(process.argv.slice(2));
  const systems = [...args.systems, ...(args.file ? splitSystems(readFileSync(args.file, "utf8")) : [])];
  let html: string | null = args.html ? readFileSync(args.html, "utf8") : null;
  let website: string | null = args.html ? `file ${args.html}` : null;
  if (args.url) {
    const page = await fetchStorefront(args.url);
    html = `${html ?? ""}\n${page.html}`;
    website = page.url.origin;
  }
  const { assessment, detected } = runAssessment(systems, html, website, args.segment);
  const manifest = JSON.parse(readFileSync(new URL("../secrets/manifest.json", import.meta.url), "utf8")) as { entries: { name: string; kind: string; description: string }[] };
  const report = renderStackReport(assessment, {
    business: args.business,
    date: new Date().toISOString().slice(0, 10),
    website,
    departmentNames: await departmentNames(),
    settings: settingsMap(manifest.entries),
  });
  if (args.out) {
    mkdirSync(args.out, { recursive: true });
    writeFileSync(join(args.out, "assessment.md"), report);
    writeFileSync(join(args.out, "instance.env"), renderInstanceEnv(assessment, args.business));
    process.stderr.write(`wrote ${join(args.out, "assessment.md")} and ${join(args.out, "instance.env")}\n`);
  }
  process.stdout.write(args.json ? `${JSON.stringify({ business: args.business, website, detected, ...assessment }, null, 2)}\n` : report);
}

main().catch((error: unknown) => {
  const message = error instanceof AssessCliError ? error.message : error instanceof Error && "code" in error && error.code === "ENOENT" ? "a file given couldn't be found" : "the assessment couldn't be made";
  process.stderr.write(`assess: ${message}\n\n${ASSESS_USAGE}\n`);
  process.exit(2);
});
