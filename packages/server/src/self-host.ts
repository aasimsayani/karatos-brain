import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generateSecret, parseManifest, type SecretEntry, type SecretsManifest } from "@karatos/core";

/**
 * The env files of a self-hosted install (scripts/install.sh): `instance.env`
 * for the instance and `postgres.env` for its database, both written from the
 * secrets manifest. A key already in a file is never changed, so running the
 * installer again, or an upgrade, only adds what is missing: a key a newer
 * manifest asks the instance to generate, say. Nothing here returns or prints
 * a value, only names.
 */

/** Postgres's service name in deploy/self-hosted/compose.yaml, which the instance reaches it by. */
export const SELF_HOST_DB_HOST = "postgres";
export const SELF_HOST_DB_USER = "brain";
export const SELF_HOST_DB_NAME = "brain";

/** Settings a self-hosted instance doesn't use: it has its own Postgres, not a Supabase project. SUPABASE_DB_URL is the installer's to set. */
const NOT_SELF_HOSTED = new Set(["SUPABASE_URL", "SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY"]);
const INSTANCE_PURPOSES = new Set(["core", "instance", "support"]);
/** Characters an unquoted Compose env file value can't safely hold. */
const UNSAFE_VALUE = /["'`$#\\\r\n]/;

export interface SelfHostOptions {
  /** INSTANCE_NAME, used only when instance.env doesn't have one yet. */
  instanceName: string;
  /** ORGANIZATION_ID, used only when instance.env doesn't have one yet. */
  organizationId: string;
  randomBytes: (n: number) => Uint8Array;
  now: Date;
  /** Whether docs/integrations/<id>.md exists, for the pointer next to each integration's settings. */
  hasIntegrationDoc?: (id: string) => boolean;
}

export interface SelfHostFiles {
  instance: string | null;
  postgres: string | null;
}

export interface SelfHostEnv {
  instance: string;
  postgres: string;
  /** Names added to each file, never values. */
  added: { instance: string[]; postgres: string[] };
  /** Problems found in values already there, named but never shown. */
  warnings: string[];
}

/** The keys an env file sets, and the ones it holds commented out (`# NAME=`), which are left off on purpose. */
export function readEnvKeys(text: string): { values: Map<string, string>; commented: Set<string> } {
  const values = new Map<string, string>();
  const commented = new Set<string>();
  for (const line of text.split("\n")) {
    const set = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (set) values.set(set[1]!, set[2]!);
    const off = /^#\s*([A-Z][A-Z0-9_]*)=/.exec(line);
    if (off) commented.add(off[1]!);
  }
  return { values, commented };
}

/**
 * The secrets an instance makes for itself: each one the manifest says to
 * generate that the instance needs whatever it connects (the API, support and
 * webhook keys), or that two or more integrations share (the customer and
 * correspondent hash keys). A vendor's own webhook secret is set when that
 * vendor is connected, so it isn't one of them.
 */
export function ownGeneratedEntries(manifest: SecretsManifest): SecretEntry[] {
  return manifest.entries.filter((entry) => {
    if (!entry.generate) return false;
    const integrations = entry.requiredFor.filter((p) => p.startsWith("integration:"));
    return entry.requiredFor.some((p) => INSTANCE_PURPOSES.has(p)) || integrations.length >= 2;
  });
}

/** Each integration's settings, by id, leaving out the instance's own generated keys and Supabase's. */
export function integrationSettings(manifest: SecretsManifest): Map<string, string[]> {
  const own = new Set(ownGeneratedEntries(manifest).map((e) => e.name));
  const byId = new Map<string, string[]>();
  for (const entry of manifest.entries) {
    if (own.has(entry.name) || NOT_SELF_HOSTED.has(entry.name)) continue;
    for (const purpose of entry.requiredFor) {
      if (!purpose.startsWith("integration:")) continue;
      const id = purpose.slice("integration:".length);
      byId.set(id, [...(byId.get(id) ?? []), entry.name]);
    }
  }
  return new Map([...byId].sort(([a], [b]) => (a < b ? -1 : 1)));
}

function fullMatch(pattern: string, value: string): boolean {
  return new RegExp(`^(?:${pattern})$`).test(value);
}

function checkOption(manifest: SecretsManifest, name: string, value: string): void {
  if (value.trim() === "" || UNSAFE_VALUE.test(value)) throw new Error(`${name} must be set, without quotes, $, #, backslashes or line breaks`);
  const pattern = manifest.entries.find((e) => e.name === name)?.pattern;
  if (pattern && !fullMatch(pattern, value)) throw new Error(`${name} "${value}" doesn't match ${pattern}`);
}

const comment = (text: string) => `# ${text}`;

/** The commented-out settings and integration pointers a new instance.env starts with. */
function optionalSection(manifest: SecretsManifest, wanted: Set<string>, hasDoc: (id: string) => boolean): string[] {
  const lines = ["", comment("Optional settings, each at its default. To change one, uncomment it and set it; see docs/deployment/instances.md.")];
  for (const entry of manifest.entries) {
    const instanceWide = entry.requiredFor.some((p) => INSTANCE_PURPOSES.has(p));
    if (!instanceWide || wanted.has(entry.name) || NOT_SELF_HOSTED.has(entry.name)) continue;
    lines.push(comment(`${entry.description}${entry.kind === "secret" ? " A secret." : ""}`));
    // The example stays in the comment, so uncommenting a line never turns on what the example names.
    const example = entry.kind === "config" && entry.example ? ` For example: ${entry.example}` : "";
    lines.push(comment(`${entry.howToGet[0]!}${example}`));
    lines.push(comment(`${entry.name}=`));
  }
  lines.push(
    "",
    comment("Vendor connections. None is set up: add an integration's id to ENABLED_INTEGRATIONS and its settings"),
    comment("below, then run scripts/install.sh again. GET /v1/integrations names any setting still missing, and"),
    comment("docs/secrets.md says where each value comes from. Never paste a value into a chat, ticket or commit."),
  );
  for (const [id, names] of integrationSettings(manifest)) {
    lines.push(comment(`${id}: ${names.join(", ")} (${hasDoc(id) ? `docs/integrations/${id}.md` : "docs/integrations.md"})`));
  }
  return lines;
}

/**
 * Works out both env files from what is there now. A key a file already has
 * keeps its value; a missing one is generated or filled in; an optional key
 * commented out (`# SUPPORT_API_KEY=`) is left off, while one the instance
 * can't start without is added again. Throws, naming the problem, when the
 * database password is gone but the instance already has a database address,
 * since a new password couldn't open the existing database.
 */
export function planSelfHostEnv(manifest: SecretsManifest, files: SelfHostFiles, options: SelfHostOptions): SelfHostEnv {
  const date = options.now.toISOString().slice(0, 10);
  const warnings: string[] = [];
  const instance = readEnvKeys(files.instance ?? "");
  const postgres = readEnvKeys(files.postgres ?? "");

  if (!postgres.values.get("POSTGRES_PASSWORD") && instance.values.has("SUPABASE_DB_URL")) {
    throw new Error(
      "postgres.env has no POSTGRES_PASSWORD, but instance.env already has SUPABASE_DB_URL. Restore postgres.env from your password manager or backup; a new password can't open the existing database.",
    );
  }

  const postgresWanted: [string, () => string][] = [
    ["POSTGRES_USER", () => SELF_HOST_DB_USER],
    ["POSTGRES_DB", () => SELF_HOST_DB_NAME],
    ["POSTGRES_PASSWORD", () => Buffer.from(options.randomBytes(32)).toString("hex")],
  ];
  const postgresAdded: string[] = [];
  const postgresValues = new Map(postgres.values);
  const postgresLines: string[] = [];
  for (const [name, make] of postgresWanted) {
    if (postgres.values.has(name)) continue;
    const value = make();
    postgresValues.set(name, value);
    postgresAdded.push(name);
    postgresLines.push(`${name}=${value}`);
  }
  const postgresText = postgresAdded.length === 0
    ? files.postgres!
    : files.postgres
      ? `${files.postgres.replace(/\n*$/, "\n")}${comment(`Added by scripts/install.sh on ${date}`)}\n${postgresLines.join("\n")}\n`
      : [
          comment("The self-hosted instance's database. Readable only by you (chmod 600); never commit it."),
          comment("Keep POSTGRES_PASSWORD in your password manager too: the database can't be opened without it."),
          ...postgresLines,
          "",
        ].join("\n");

  if (postgresValues.get("POSTGRES_PASSWORD") === "") throw new Error("POSTGRES_PASSWORD in postgres.env is empty; delete the line to have one generated, or set it");

  const dbUrl = () => {
    // Joined, not written out as one URL, so the secrets scan doesn't take the template for a password in the source.
    const login = [postgresValues.get("POSTGRES_USER")!, postgresValues.get("POSTGRES_PASSWORD")!].map(encodeURIComponent).join(":");
    return `postgresql://${login}@${SELF_HOST_DB_HOST}:5432/${encodeURIComponent(postgresValues.get("POSTGRES_DB")!)}`;
  };
  const own = ownGeneratedEntries(manifest);
  // [name, make the value, whether commenting it out keeps it off]. The instance can't start without the rest.
  const instanceWanted: [string, () => string, boolean][] = [
    ["INSTANCE_NAME", () => (checkOption(manifest, "INSTANCE_NAME", options.instanceName), options.instanceName), false],
    ["ORGANIZATION_ID", () => (checkOption(manifest, "ORGANIZATION_ID", options.organizationId), options.organizationId), false],
    ["SUPABASE_DB_URL", dbUrl, false],
    ["MIGRATE_ON_START", () => "true", false],
    ...own.map((entry): [string, () => string, boolean] => [
      entry.name,
      () => generateSecret(entry, options.randomBytes),
      !entry.requiredFor.some((p) => p === "core" || p === "instance"),
    ]),
  ];

  const instanceAdded: string[] = [];
  const instanceLines: string[] = [];
  for (const [name, make, canBeOff] of instanceWanted) {
    if (instance.values.has(name) || (canBeOff && instance.commented.has(name))) continue;
    instanceLines.push(`${name}=${make()}`);
    instanceAdded.push(name);
  }

  for (const entry of [...own, ...manifest.entries.filter((e) => e.name === "ORGANIZATION_ID")]) {
    const value = instance.values.get(entry.name);
    if (value !== undefined && entry.pattern && !fullMatch(entry.pattern, value)) {
      warnings.push(`${entry.name} in instance.env doesn't match ${entry.pattern}; it was left as it is`);
    }
  }
  const support = instance.values.get("SUPPORT_API_KEY");
  if (support !== undefined && support === instance.values.get("INSTANCE_API_KEY")) {
    warnings.push("SUPPORT_API_KEY is the same as INSTANCE_API_KEY, and the instance won't start until they differ");
  }

  let instanceText: string;
  if (instanceAdded.length === 0) instanceText = files.instance!;
  else if (files.instance) {
    instanceText = `${files.instance.replace(/\n*$/, "\n")}${comment(`Added by scripts/install.sh on ${date}`)}\n${instanceLines.join("\n")}\n`;
  } else {
    instanceText = [
      comment(`Settings and secrets for this self-hosted instance, written by scripts/install.sh on ${date}.`),
      comment("Readable only by you (chmod 600). Never commit it, and never paste a value into a chat or ticket."),
      comment("The installer never changes a value here, and adds only what is missing. Comment a key out (# NAME=)"),
      comment("to keep it off: # SUPPORT_API_KEY= turns support access off. Keep CUSTOMER_REF_KEY in your password"),
      comment("manager: customers' earlier records stop linking to new ones without it. See docs/deployment/self-hosted.md."),
      ...instanceLines,
      ...optionalSection(manifest, new Set(instanceWanted.map(([name]) => name)), options.hasIntegrationDoc ?? (() => false)),
      "",
    ].join("\n");
  }

  return { instance: instanceText, postgres: postgresText, added: { instance: instanceAdded, postgres: postgresAdded }, warnings };
}

/**
 * Writes a file readable only by its owner, through a temporary file so a reader never sees half of it.
 * The mode is set again because writeFileSync applies it only when it creates the file, not to one left behind.
 */
function writePrivate(path: string, text: string): void {
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, text, { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

export interface SelfHostRun {
  /** The directory holding instance.env and postgres.env. */
  dir: string;
  manifestPath: string;
  docsDir: string;
  instanceName: string;
  organizationId: string;
  randomBytes: (n: number) => Uint8Array;
  now: Date;
  log: (line: string) => void;
}

/**
 * Brings instance.env and postgres.env in `dir` up to date and makes both
 * readable only by their owner, logging the names it added and any warnings.
 */
export function writeSelfHostEnv(run: SelfHostRun): SelfHostEnv {
  const manifest = parseManifest(JSON.parse(readFileSync(run.manifestPath, "utf8")));
  const read = (name: string) => (existsSync(join(run.dir, name)) ? readFileSync(join(run.dir, name), "utf8") : null);
  const files: SelfHostFiles = { instance: read("instance.env"), postgres: read("postgres.env") };
  const env = planSelfHostEnv(manifest, files, {
    instanceName: run.instanceName,
    organizationId: run.organizationId,
    randomBytes: run.randomBytes,
    now: run.now,
    hasIntegrationDoc: (id) => existsSync(join(run.docsDir, "integrations", `${id}.md`)),
  });
  // postgres.env first: instance.env's database address is built from its password.
  for (const [name, text, added] of [
    ["postgres.env", env.postgres, env.added.postgres],
    ["instance.env", env.instance, env.added.instance],
  ] as const) {
    const path = join(run.dir, name);
    // A file left as it was is still made private again, in case its mode was loosened by hand.
    if (text !== files[name === "postgres.env" ? "postgres" : "instance"]) writePrivate(path, text);
    else chmodSync(path, 0o600);
    run.log(added.length ? `${name}: added ${added.join(", ")}` : `${name}: nothing to add, every value kept`);
  }
  for (const warning of env.warnings) run.log(`warning: ${warning}`);
  return env;
}
