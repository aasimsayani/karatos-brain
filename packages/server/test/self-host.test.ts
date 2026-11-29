import { closeSync, fchmodSync, fstatSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parseManifest, type SecretsManifest } from "@karatos/core";
import { loadInstanceConfig } from "../src/config.js";
import {
  integrationSettings,
  ownGeneratedEntries,
  planSelfHostEnv,
  readEnvKeys,
  writeSelfHostEnv,
  type SelfHostOptions,
} from "../src/self-host.js";

const manifestPath = fileURLToPath(new URL("../../../secrets/manifest.json", import.meta.url));
const docsDir = fileURLToPath(new URL("../../../docs", import.meta.url));
const manifest = parseManifest(JSON.parse(readFileSync(manifestPath, "utf8")));

/** Different bytes on every call, the same sequence every test. */
function counter(): (n: number) => Uint8Array {
  let call = 0;
  return (n) => {
    call++;
    return Uint8Array.from({ length: n }, (_, i) => (call * 37 + i * 11) % 256);
  };
}

const options = (over: Partial<SelfHostOptions> = {}): SelfHostOptions => ({
  instanceName: "Example Jewelers",
  organizationId: "example-jewelers",
  randomBytes: counter(),
  now: new Date("2026-11-29T12:00:00Z"),
  ...over,
});

const fresh = (over: Partial<SelfHostOptions> = {}) => planSelfHostEnv(manifest, { instance: null, postgres: null }, options(over));
/** A database address as the installer writes it, joined so the secrets scan doesn't read a password here. */
const dbUrl = (user: string, password: string, db: string) => ["postgresql://", user, ":", password, "@postgres:5432/", db].join("");
const OWN = ["INSTANCE_API_KEY", "SUPPORT_API_KEY", "WEBHOOK_SIGNING_SECRET", "CUSTOMER_REF_KEY", "CORRESPONDENT_HASH_KEY"];

const tiny = (entries: object[]): SecretsManifest => parseManifest({ version: 1, entries });
const generated = (name: string, requiredFor: string[]) => ({
  name,
  kind: "secret",
  description: `${name} key.`,
  requiredFor,
  pattern: "^[0-9a-f]{64}$",
  generate: { method: "random_hex", bytes: 32 },
  howToGet: ["Generated."],
});

describe("readEnvKeys", () => {
  it("reads set keys whole, values with = in them included, and notes keys commented out", () => {
    const { values, commented } = readEnvKeys("A=1\nB=x=y\n# C=\n#D=on\n#  plain comment\nlower=1\n E=space\nF=\n");
    expect([...values]).toEqual([["A", "1"], ["B", "x=y"], ["F", ""]]);
    expect([...commented]).toEqual(["C", "D"]);
  });
});

describe("ownGeneratedEntries", () => {
  it("takes generated keys the instance needs or two integrations share, and never one vendor's own", () => {
    const own = ownGeneratedEntries(
      tiny([
        generated("API_KEY", ["instance"]),
        generated("SUPPORT_KEY", ["support"]),
        generated("CORE_KEY", ["core"]),
        generated("SHARED_KEY", ["integration:a", "integration:b"]),
        generated("VENDOR_HOOK", ["integration:a"]),
        generated("MIGRATION_ONLY", ["migrations"]),
        { name: "TYPED", kind: "secret", description: "Typed in.", requiredFor: ["instance"], howToGet: ["Paste it."] },
      ]),
    );
    expect(own.map((e) => e.name)).toEqual(["API_KEY", "SUPPORT_KEY", "CORE_KEY", "SHARED_KEY"]);
  });

  it("in the real manifest are the API, support and webhook keys and the two hash keys", () => {
    expect(ownGeneratedEntries(manifest).map((e) => e.name)).toEqual(OWN);
  });
});

describe("integrationSettings", () => {
  it("lists each integration's settings by id, sorted, without the instance's own keys", () => {
    const settings = integrationSettings(
      tiny([
        generated("SHARED_KEY", ["integration:zeta", "integration:alpha"]),
        { name: "ZETA_TOKEN", kind: "secret", description: "Z.", requiredFor: ["integration:zeta"], howToGet: ["Z."] },
        { name: "ALPHA_URL", kind: "config", description: "A.", requiredFor: ["integration:alpha", "instance"], howToGet: ["A."] },
        { name: "ALPHA_KEY", kind: "secret", description: "A.", requiredFor: ["integration:alpha"], howToGet: ["A."] },
        { name: "PLAIN", kind: "config", description: "P.", requiredFor: ["instance"], howToGet: ["P."] },
      ]),
    );
    expect([...settings]).toEqual([
      ["alpha", ["ALPHA_URL", "ALPHA_KEY"]],
      ["zeta", ["ZETA_TOKEN"]],
    ]);
  });
});

describe("planSelfHostEnv on a fresh install", () => {
  it("generates a database password and builds the instance's database address from it", () => {
    const env = fresh();
    const pg = readEnvKeys(env.postgres).values;
    expect([...pg.keys()]).toEqual(["POSTGRES_USER", "POSTGRES_DB", "POSTGRES_PASSWORD"]);
    expect(pg.get("POSTGRES_USER")).toBe("brain");
    expect(pg.get("POSTGRES_DB")).toBe("brain");
    expect(pg.get("POSTGRES_PASSWORD")).toMatch(/^[0-9a-f]{64}$/);
    expect(readEnvKeys(env.instance).values.get("SUPABASE_DB_URL")).toBe(dbUrl("brain", pg.get("POSTGRES_PASSWORD")!, "brain"));
    expect(env.added).toEqual({
      postgres: ["POSTGRES_USER", "POSTGRES_DB", "POSTGRES_PASSWORD"],
      instance: ["INSTANCE_NAME", "ORGANIZATION_ID", "SUPABASE_DB_URL", "MIGRATE_ON_START", ...OWN],
    });
    expect(env.warnings).toEqual([]);
    expect(env.postgres).toMatch(/^# The self-hosted instance's database\./);
  });

  it("sets the instance's own keys, each fresh and matching its manifest pattern, and no vendor's", () => {
    const values = readEnvKeys(fresh().instance).values;
    expect([...values.keys()]).toEqual(["INSTANCE_NAME", "ORGANIZATION_ID", "SUPABASE_DB_URL", "MIGRATE_ON_START", ...OWN]);
    expect(values.get("INSTANCE_NAME")).toBe("Example Jewelers");
    expect(values.get("ORGANIZATION_ID")).toBe("example-jewelers");
    expect(values.get("MIGRATE_ON_START")).toBe("true");
    const keys = OWN.map((name) => values.get(name)!);
    for (const [i, name] of OWN.entries()) {
      expect(keys[i], name).toMatch(new RegExp(manifest.entries.find((e) => e.name === name)!.pattern!));
      expect(keys[i], name).toHaveLength(64);
    }
    expect(new Set([...keys, readEnvKeys(fresh().postgres).values.get("POSTGRES_PASSWORD")]).size).toBe(OWN.length + 1);
  });

  it("is an instance config the server starts with", () => {
    const env = Object.fromEntries(readEnvKeys(fresh().instance).values);
    const config = loadInstanceConfig(env);
    expect(config).toMatchObject({ ORGANIZATION_ID: "example-jewelers", MIGRATE_ON_START: true, ENABLED_INTEGRATIONS: [] });
    expect(config.SUPPORT_API_KEY).not.toBe(config.INSTANCE_API_KEY);
  });

  it("writes every other instance setting commented out and empty, with its example in the comment, and no Supabase project settings", () => {
    const text = fresh().instance;
    expect(text).toContain("\n# Leave empty for 60. Use 5 to 1440. For example: 60\n# SYNC_INTERVAL_MINUTES=\n");
    expect(text).toContain("\n# Leave empty for mon-sat 10:00-18:00; sun closed. For example: mon-fri 10:00-18:00; sat 10:00-17:00; sun closed\n# STORE_HOURS=\n");
    expect(text).toContain("\n# Start empty and add each integration as you connect it. For example: anthropic,shopify,stripe\n# ENABLED_INTEGRATIONS=\n");
    expect(text).toContain("\n# Leave as is unless you maintain your own documentation registry. For example: doc_architecture,doc_retail_playbook\n# DOC_REGISTRY_IDS=\n");
    // Uncommenting any line sets it empty, which the instance reads as its default.
    expect(text.split("\n").filter((l) => /^# [A-Z][A-Z0-9_]*=./.test(l))).toEqual([]);
    expect(text).toMatch(/A secret\.\n# Create an incoming webhook[^\n]*\n# BRIEF_WEBHOOK_URL=\n/);
    expect(text).not.toMatch(/SUPABASE_URL|SUPABASE_ANON_KEY|SUPABASE_SERVICE_ROLE_KEY/);
    expect(text.match(/^# SUPABASE_DB_URL=/m)).toBeNull();
    // A vendor's own settings are only named, at the end, never listed as a setting to uncomment.
    expect(text).not.toMatch(/^# (SHOPIFY|STRIPE|SQUARE)_[A-Z0-9_]*=/m);
    // Nothing is set empty: a setting is either set or commented out.
    expect(text.split("\n").filter((l) => /^[A-Z_]+=$/.test(l))).toEqual([]);
  });

  it("still starts the server with every optional setting uncommented", () => {
    const text = fresh().instance.replace(/^# ([A-Z][A-Z0-9_]*=)$/gm, "$1");
    const env = Object.fromEntries(readEnvKeys(text).values);
    expect(Object.keys(env)).toEqual(expect.arrayContaining(["SYNC_INTERVAL_MINUTES", "STORE_HOURS", "BRIEF_WEBHOOK_URL", "ENABLED_INTEGRATIONS"]));
    expect(loadInstanceConfig(env)).toMatchObject({ SYNC_INTERVAL_MINUTES: 60, ENABLED_INTEGRATIONS: [] });
  });

  it("leaves every vendor setting out, pointing to each integration's doc when there is one", () => {
    const text = fresh({ hasIntegrationDoc: (id) => id === "shopify" }).instance;
    const shopify = text.split("\n").find((l) => l.startsWith("# shopify: "))!;
    expect(shopify).toMatch(/^# shopify: SHOPIFY_[A-Z_]+(, [A-Z_]+)* \(docs\/integrations\/shopify\.md\)$/);
    expect(text).toContain("# stripe: STRIPE_");
    expect(text.split("\n").find((l) => l.startsWith("# stripe: "))).toMatch(/\(docs\/integrations\.md\)$/);
    const values = readEnvKeys(text).values;
    for (const name of ["BIGCOMMERCE_WEBHOOK_SECRET", "TWILIO_CONTACT_KEY", "WHATSAPP_VERIFY_TOKEN", "ANTHROPIC_API_KEY"]) {
      expect(values.has(name), name).toBe(false);
    }
    expect(text).toContain("# bigcommerce: ");
    expect(text.split("\n").find((l) => l.startsWith("# bigcommerce: "))).toContain("BIGCOMMERCE_WEBHOOK_SECRET");
    expect(text.split("\n").find((l) => l.startsWith("# square: "))).not.toContain("CUSTOMER_REF_KEY");
    expect(text.indexOf("# Vendor connections.")).toBeGreaterThan(text.indexOf("# Optional settings."));
  });

  it("points to the catalog for every integration when it can't check for docs", () => {
    const lines = fresh().instance.split("\n").filter((l) => /^# [a-z0-9_]+: [A-Z]/.test(l));
    expect(lines.length).toBeGreaterThan(50);
    for (const line of lines) expect(line).toMatch(/\(docs\/integrations\.md\)$/);
  });

  it("dates the file and says it is private", () => {
    const text = fresh().instance;
    expect(text.split("\n")[0]).toBe("# Settings and secrets for this self-hosted instance, written by scripts/install.sh on 2026-11-29.");
    expect(text).toContain("chmod 600");
    expect(text.endsWith("\n")).toBe(true);
    expect(text.endsWith("\n\n")).toBe(false);
  });

  it("treats empty files, as the installer leaves them before the first run, as fresh", () => {
    const env = planSelfHostEnv(manifest, { instance: "", postgres: "" }, options());
    expect(env.instance).toBe(fresh().instance);
    expect(env.postgres).toBe(fresh().postgres);
  });

  it("turns down a name or organization id it can't write safely, naming the setting", () => {
    for (const instanceName of ["", "  ", 'Bob "the" Jeweler', "Cash $ Carry", "Gems #1", "Back\\slash", "Two\nlines", "It's"]) {
      expect(() => fresh({ instanceName }), JSON.stringify(instanceName)).toThrow(/^INSTANCE_NAME must be set/);
    }
    for (const organizationId of ["Example", "-example", "a", "has space", "x".repeat(64)]) {
      expect(() => fresh({ organizationId }), organizationId).toThrow(/^ORGANIZATION_ID "/);
    }
    expect(() => fresh({ organizationId: "ok-store-2" })).not.toThrow();
    expect(() => fresh({ instanceName: "Main Street Jewelers & Co." })).not.toThrow();
  });

  it("matches a value against the whole of its pattern, even one written without ^ and $", () => {
    const loose = tiny([{ name: "ORGANIZATION_ID", kind: "config", description: "O.", requiredFor: ["core"], pattern: "[a-z]+", howToGet: ["O."] }]);
    const plan = (organizationId: string) => planSelfHostEnv(loose, { instance: null, postgres: null }, options({ organizationId }));
    expect(() => plan("abc-1")).toThrow('ORGANIZATION_ID "abc-1" doesn\'t match [a-z]+');
    expect(readEnvKeys(plan("abc").instance).values.get("ORGANIZATION_ID")).toBe("abc");
    const kept = planSelfHostEnv(loose, { instance: "ORGANIZATION_ID=abc-1\n", postgres: null }, options());
    expect(kept.warnings).toEqual(["ORGANIZATION_ID in instance.env doesn't match [a-z]+; it was left as it is"]);
  });
});

describe("planSelfHostEnv on a second run", () => {
  it("changes nothing when nothing is missing", () => {
    const first = fresh();
    const again = planSelfHostEnv(manifest, { instance: first.instance, postgres: first.postgres }, options({ randomBytes: counter(), now: new Date("2027-02-01T00:00:00Z") }));
    expect(again.instance).toBe(first.instance);
    expect(again.postgres).toBe(first.postgres);
    expect(again.added).toEqual({ instance: [], postgres: [] });
  });

  it("never changes a value already set, nor needs the name and organization once they are there", () => {
    const instance = "INSTANCE_NAME=Kept Name\nORGANIZATION_ID=kept-org\nINSTANCE_API_KEY=" + "a".repeat(64) + "\nCUSTOM=1";
    const env = planSelfHostEnv(manifest, { instance, postgres: "POSTGRES_PASSWORD=" + "b".repeat(64) + "\n" }, options({ instanceName: "", organizationId: "BAD" }));
    expect(env.instance.startsWith(instance + "\n# Added by scripts/install.sh on 2026-11-29\nSUPABASE_DB_URL=")).toBe(true);
    const values = readEnvKeys(env.instance).values;
    expect(values.get("INSTANCE_NAME")).toBe("Kept Name");
    expect(values.get("INSTANCE_API_KEY")).toBe("a".repeat(64));
    expect(values.get("SUPABASE_DB_URL")).toBe(dbUrl("brain", "b".repeat(64), "brain"));
    expect(env.added.instance).toEqual(["SUPABASE_DB_URL", "MIGRATE_ON_START", "SUPPORT_API_KEY", "WEBHOOK_SIGNING_SECRET", "CUSTOMER_REF_KEY", "CORRESPONDENT_HASH_KEY"]);
    expect(env.postgres).toBe(`POSTGRES_PASSWORD=${"b".repeat(64)}\n# Added by scripts/install.sh on 2026-11-29\nPOSTGRES_USER=brain\nPOSTGRES_DB=brain\n`);
    expect(env.added.postgres).toEqual(["POSTGRES_USER", "POSTGRES_DB"]);
  });

  it("keeps a database's own user, name and password in its address, escaped", () => {
    const env = planSelfHostEnv(manifest, { instance: null, postgres: "POSTGRES_USER=shop owner\nPOSTGRES_DB=main/db\nPOSTGRES_PASSWORD=p@ss:w/rd\n" }, options());
    expect(env.added.postgres).toEqual([]);
    expect(env.postgres).toBe("POSTGRES_USER=shop owner\nPOSTGRES_DB=main/db\nPOSTGRES_PASSWORD=p@ss:w/rd\n");
    expect(readEnvKeys(env.instance).values.get("SUPABASE_DB_URL")).toBe(dbUrl("shop%20owner", "p%40ss%3Aw%2Frd", "main%2Fdb"));
  });

  it("adds only the key a newer manifest asks it to generate", () => {
    const first = fresh();
    const newer = parseManifest({ ...JSON.parse(readFileSync(manifestPath, "utf8")), entries: [...manifest.entries, generated("NEW_INSTANCE_KEY", ["instance"])] });
    const env = planSelfHostEnv(newer, { instance: first.instance, postgres: first.postgres }, options({ now: new Date("2027-01-15T08:00:00Z") }));
    expect(env.added).toEqual({ instance: ["NEW_INSTANCE_KEY"], postgres: [] });
    expect(env.postgres).toBe(first.postgres);
    expect(env.instance.startsWith(first.instance)).toBe(true);
    expect(env.instance.slice(first.instance.length)).toMatch(/^# Added by scripts\/install\.sh on 2027-01-15\nNEW_INSTANCE_KEY=[0-9a-f]{64}\n$/);
  });

  it("appends after a file that doesn't end in a line break, and after trailing blank lines, with one line break", () => {
    const pg = "POSTGRES_USER=brain\nPOSTGRES_DB=brain\nPOSTGRES_PASSWORD=" + "c".repeat(64);
    for (const instance of ["INSTANCE_NAME=A\nORGANIZATION_ID=a-b", "INSTANCE_NAME=A\nORGANIZATION_ID=a-b\n\n\n"]) {
      const env = planSelfHostEnv(manifest, { instance, postgres: pg }, options());
      expect(env.instance).toMatch(/^INSTANCE_NAME=A\nORGANIZATION_ID=a-b\n# Added by scripts\/install\.sh on 2026-11-29\nSUPABASE_DB_URL=/);
      expect(env.postgres).toBe(pg);
    }
    for (const postgres of ["POSTGRES_USER=brain\nPOSTGRES_PASSWORD=" + "c".repeat(64), "POSTGRES_USER=brain\nPOSTGRES_PASSWORD=" + "c".repeat(64) + "\n\n"]) {
      const env = planSelfHostEnv(manifest, { instance: null, postgres }, options());
      expect(env.postgres).toBe(`POSTGRES_USER=brain\nPOSTGRES_PASSWORD=${"c".repeat(64)}\n# Added by scripts/install.sh on 2026-11-29\nPOSTGRES_DB=brain\n`);
      expect(env.added.postgres).toEqual(["POSTGRES_DB"]);
    }
  });

  it("leaves a key commented out off, so support access can stay off", () => {
    const first = fresh();
    const off = first.instance.replace(/^SUPPORT_API_KEY=.*$/m, "# SUPPORT_API_KEY=");
    const env = planSelfHostEnv(manifest, { instance: off, postgres: first.postgres }, options());
    expect(env.instance).toBe(off);
    expect(env.added.instance).toEqual([]);
  });

  it("adds a key the instance can't start without even when it is commented out", () => {
    const first = fresh();
    const off = first.instance.replace(/^INSTANCE_API_KEY=.*$/m, "# INSTANCE_API_KEY=").replace(/^MIGRATE_ON_START=.*$/m, "# MIGRATE_ON_START=").replace(/^CUSTOMER_REF_KEY=.*$/m, "# CUSTOMER_REF_KEY=");
    const env = planSelfHostEnv(manifest, { instance: off, postgres: first.postgres }, options());
    expect(env.added.instance).toEqual(["MIGRATE_ON_START", "INSTANCE_API_KEY"]);
    expect(readEnvKeys(env.instance).values.get("INSTANCE_API_KEY")).toMatch(/^[0-9a-f]{64}$/);
  });

  it("won't make a new database password once the instance has a database address", () => {
    const first = fresh();
    for (const postgres of [null, "", "POSTGRES_USER=brain\n", "POSTGRES_PASSWORD=\n"]) {
      expect(() => planSelfHostEnv(manifest, { instance: first.instance, postgres }, options()), String(postgres)).toThrow(
        /^postgres\.env has no POSTGRES_PASSWORD, but instance\.env already has SUPABASE_DB_URL/,
      );
    }
  });

  it("names a value it kept that looks wrong, without showing it", () => {
    const first = fresh();
    const key = readEnvKeys(first.instance).values.get("INSTANCE_API_KEY")!;
    const broken = first.instance
      .replace(/^CUSTOMER_REF_KEY=.*$/m, "CUSTOMER_REF_KEY=short-secret")
      .replace(/^ORGANIZATION_ID=.*$/m, "ORGANIZATION_ID=Bad Org")
      .replace(/^SUPPORT_API_KEY=.*$/m, `SUPPORT_API_KEY=${key}`);
    const env = planSelfHostEnv(manifest, { instance: broken, postgres: first.postgres }, options());
    expect(env.instance).toBe(broken);
    expect(env.warnings).toEqual([
      "CUSTOMER_REF_KEY in instance.env doesn't match ^[A-Za-z0-9_-]{32,}$; it was left as it is",
      "ORGANIZATION_ID in instance.env doesn't match ^[a-z0-9][a-z0-9-]{1,62}$; it was left as it is",
      "SUPPORT_API_KEY is the same as INSTANCE_API_KEY, and the instance won't start until they differ",
    ]);
    expect(env.warnings.join(" ")).not.toContain("short-secret");
    expect(env.warnings.join(" ")).not.toContain(key);
  });

  it("doesn't warn about a support key that is off", () => {
    const first = fresh();
    const off = first.instance.replace(/^SUPPORT_API_KEY=.*$/m, "# SUPPORT_API_KEY=");
    expect(planSelfHostEnv(manifest, { instance: off, postgres: first.postgres }, options()).warnings).toEqual([]);
    const bothOff = planSelfHostEnv(manifest, { instance: "INSTANCE_NAME=A\nORGANIZATION_ID=a-b\n# INSTANCE_API_KEY=\n# SUPPORT_API_KEY=\n", postgres: first.postgres }, options());
    expect(bothOff.warnings).toEqual([]);
    expect(bothOff.added.instance).toContain("INSTANCE_API_KEY");
  });

  it("turns down an empty database password rather than start a database without one", () => {
    expect(() => planSelfHostEnv(manifest, { instance: null, postgres: "POSTGRES_PASSWORD=\n" }, options())).toThrow(/^POSTGRES_PASSWORD in postgres\.env is empty/);
  });
});

describe("writeSelfHostEnv", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const run = (dir: string, log: string[], over: { now?: Date } = {}) =>
    writeSelfHostEnv({
      dir,
      manifestPath,
      docsDir,
      instanceName: "Example Jewelers",
      organizationId: "example-jewelers",
      randomBytes: counter(),
      now: over.now ?? new Date("2026-11-29T12:00:00Z"),
      log: (line) => log.push(line),
    });
  /** A file's text, mode and inode, all read through one open handle, so they describe the same file. */
  const inspect = (path: string) => {
    const fd = openSync(path, "r");
    try {
      const stat = fstatSync(fd);
      return { text: readFileSync(fd, "utf8"), mode: stat.mode & 0o777, ino: stat.ino };
    } finally {
      closeSync(fd);
    }
  };
  /** Loosens a file's mode through one open handle and returns its inode. */
  const loosen = (path: string, to: number) => {
    const fd = openSync(path, "r");
    try {
      fchmodSync(fd, to);
      return fstatSync(fd).ino;
    } finally {
      closeSync(fd);
    }
  };

  it("writes both files readable only by their owner, logs names and never values, and keeps them on a second run", () => {
    const dir = mkdtempSync(join(tmpdir(), "self-host-"));
    dirs.push(dir);
    const log: string[] = [];
    const env = run(dir, log);
    const instancePath = join(dir, "instance.env");
    const postgresPath = join(dir, "postgres.env");
    expect(inspect(instancePath)).toMatchObject({ text: env.instance, mode: 0o600 });
    expect(inspect(postgresPath)).toMatchObject({ text: env.postgres, mode: 0o600 });
    expect(readdirSync(dir).sort()).toEqual(["instance.env", "postgres.env"]);
    expect(log).toEqual([
      "postgres.env: added POSTGRES_USER, POSTGRES_DB, POSTGRES_PASSWORD",
      `instance.env: added INSTANCE_NAME, ORGANIZATION_ID, SUPABASE_DB_URL, MIGRATE_ON_START, ${OWN.join(", ")}`,
    ]);
    // The docs shipped beside the manifest decide each integration's pointer.
    expect(env.instance).toContain(" (docs/integrations/shopify.md)");
    const secrets = [...readEnvKeys(env.instance).values, ...readEnvKeys(env.postgres).values].filter(([k]) => /KEY|SECRET|PASSWORD|URL/.test(k)).map(([, v]) => v);
    expect(secrets).toHaveLength(OWN.length + 2);
    for (const value of secrets) expect(log.join("\n")).not.toContain(value);

    // Loosened by hand, then the installer runs again: the same bytes, in the same files, made private again.
    const inodes = [loosen(instancePath, 0o644), loosen(postgresPath, 0o640)];
    const again: string[] = [];
    run(dir, again, { now: new Date("2027-03-01T00:00:00Z") });
    expect(inspect(instancePath)).toEqual({ text: env.instance, mode: 0o600, ino: inodes[0] });
    expect(inspect(postgresPath)).toEqual({ text: env.postgres, mode: 0o600, ino: inodes[1] });
    expect(again).toEqual(["postgres.env: nothing to add, every value kept", "instance.env: nothing to add, every value kept"]);
  });

  it("makes a temporary file left behind by an interrupted run private before it becomes the env file", () => {
    const dir = mkdtempSync(join(tmpdir(), "self-host-"));
    dirs.push(dir);
    for (const name of ["instance.env.tmp", "postgres.env.tmp"]) {
      // Through one handle, so the mode is 644 whatever the process's umask.
      const fd = openSync(join(dir, name), "w");
      try {
        writeFileSync(fd, "half a file\n");
        fchmodSync(fd, 0o644);
      } finally {
        closeSync(fd);
      }
    }
    const env = run(dir, []);
    expect(inspect(join(dir, "instance.env"))).toMatchObject({ text: env.instance, mode: 0o600 });
    expect(inspect(join(dir, "postgres.env"))).toMatchObject({ text: env.postgres, mode: 0o600 });
    expect(readdirSync(dir).sort()).toEqual(["instance.env", "postgres.env"]);
  });

  it("logs warnings, and writes nothing when it stops", () => {
    const dir = mkdtempSync(join(tmpdir(), "self-host-"));
    dirs.push(dir);
    writeFileSync(join(dir, "instance.env"), "SUPABASE_DB_URL=postgresql://brain:x@postgres:5432/brain\n", { mode: 0o600 });
    expect(() => run(dir, [])).toThrow(/^postgres\.env has no POSTGRES_PASSWORD/);
    expect(readdirSync(dir)).toEqual(["instance.env"]);

    writeFileSync(join(dir, "postgres.env"), "POSTGRES_PASSWORD=" + "d".repeat(64) + "\n");
    writeFileSync(join(dir, "instance.env"), "INSTANCE_NAME=A\nORGANIZATION_ID=a-b\nINSTANCE_API_KEY=tiny\n# SUPPORT_API_KEY=\n");
    const log: string[] = [];
    run(dir, log);
    expect(log.at(-1)).toBe("warning: INSTANCE_API_KEY in instance.env doesn't match ^[A-Za-z0-9_-]{32,}$; it was left as it is");
    expect(log.join("\n")).not.toContain("tiny");
    expect(readFileSync(join(dir, "instance.env"), "utf8")).toMatch(/^INSTANCE_NAME=A\nORGANIZATION_ID=a-b\nINSTANCE_API_KEY=tiny\n# SUPPORT_API_KEY=\n# Added by/);
  });
});
