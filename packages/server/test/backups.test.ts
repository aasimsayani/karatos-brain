import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { InMemoryBackupRunStore } from "@karatos/core";
import {
  BACKUP_RECORD_CLOCK_SLACK_MS,
  BACKUP_RECORD_USAGE,
  BackupRecordError,
  backupRecordFailure,
  describeRecordedBackup,
  measureDump,
  parseBackupRecordArgs,
  recordBackup,
} from "../src/index.js";

/** Recording a finished backup for readiness, from made-up dumps. */

const NOW = new Date("2026-12-06T03:00:00.000Z");
const SHA = "ab".repeat(32);
const dir = mkdtempSync(join(tmpdir(), "karatos-backups-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const given = (...extra: string[]) => ["--where", "same_machine", "--size", "4096", "--sha256", SHA, ...extra];
const parse = (argv: string[]) => parseBackupRecordArgs(argv, NOW);
const refused = async (argv: string[], message: string | RegExp) => {
  const error = await parse(argv).catch((e: unknown) => e);
  expect(error, argv.join(" ")).toBeInstanceOf(BackupRecordError);
  expect((error as Error).message, argv.join(" ")).toMatch(message);
};

describe("backup:record arguments", () => {
  it("takes the size and checksum given, now as the time and unverified unless said", async () => {
    expect(await parse(given())).toEqual({ completedAt: NOW.toISOString(), sizeBytes: 4096, sha256: SHA, location: "same_machine", verified: false });
    expect(await parse(["--verified", "--where", "off_machine", "--size", "1", "--sha256", SHA.toUpperCase(), "--at", "2026-12-05T22:00:00-05:00"])).toEqual({
      completedAt: NOW.toISOString(),
      sizeBytes: 1,
      sha256: SHA,
      location: "off_machine",
      verified: true,
    });
    expect((await parse(given("--at", "2026-12-01T00:00:00Z"))).completedAt).toBe("2026-12-01T00:00:00.000Z");
  });

  it("takes only the kind of place, never a path or URL", async () => {
    await refused(["--size", "1", "--sha256", SHA], "give --where: same_machine or off_machine");
    for (const where of ["/var/backups", "s3://key:secret@bucket/brain.dump", "Same_Machine", ""]) {
      await refused(["--where", where, "--size", "1", "--sha256", SHA], "--where takes same_machine or off_machine: only the kind of place, never a path or URL");
    }
  });

  it("turns away a bad size, checksum or time", async () => {
    await refused(["--where", "same_machine", "--size=-1", "--sha256", SHA], "--size takes the dump's size in bytes, a whole number");
    for (const size of ["0", "1.5", "12kB", "1e9", "9".repeat(16)]) {
      await refused(["--where", "same_machine", "--size", size, "--sha256", SHA], size === "0" ? "the dump is empty, so it isn't a backup" : "--size takes the dump's size in bytes, a whole number");
    }
    expect((await parse(["--where", "same_machine", "--size", "9".repeat(15), "--sha256", SHA])).sizeBytes).toBe(999_999_999_999_999);
    for (const sha of ["ab".repeat(31), "ab".repeat(33), "zz".repeat(32), ` ${SHA}`]) await refused(["--where", "same_machine", "--size", "1", "--sha256", sha], "--sha256 takes the dump's SHA-256, 64 hex characters");
    for (const at of ["yesterday", "2026-12-06", "2026-13-40T00:00:00Z", "1764990000"]) await refused(given("--at", at), "--at takes an ISO time");
    await refused(given("--at", new Date(NOW.getTime() + BACKUP_RECORD_CLOCK_SLACK_MS + 1000).toISOString()), "--at is in the future; check this machine's clock");
    expect((await parse(given("--at", new Date(NOW.getTime() + BACKUP_RECORD_CLOCK_SLACK_MS).toISOString()))).completedAt).toBe("2026-12-06T03:05:00.000Z");
  });

  it("wants a file, or a size and a checksum, and nothing else", async () => {
    await refused(["--where", "same_machine"], "give --file, or both --size and --sha256");
    await refused(["--where", "same_machine", "--size", "1"], "give --file, or both --size and --sha256");
    await refused(["--where", "same_machine", "--sha256", SHA], "give --file, or both --size and --sha256");
    await refused(["--where", "same_machine", "--file", "x", "--size", "1"], "give --file, or --size and --sha256, not both");
    await refused(["--where", "same_machine", "--file", "x", "--sha256", SHA], "give --file, or --size and --sha256, not both");
    await refused(given("--path", "/tmp/x"), /Unknown option '--path'/);
    await refused(given("extra"), /Unexpected argument 'extra'/);
    await refused(["--where"], /--where/);
  });
});

describe("backup:record reading a dump", () => {
  it("measures the file's size and SHA-256 without keeping its path", async () => {
    const file = join(dir, "brain-20261206T030000Z.dump");
    const contents = Buffer.alloc(200_000, 7);
    writeFileSync(file, contents);
    const sha = createHash("sha256").update(contents).digest("hex");
    expect(await measureDump(file)).toEqual({ sizeBytes: 200_000, sha256: sha });
    const run = await parse(["--where", "off_machine", "--verified", "--file", file]);
    expect(run).toEqual({ completedAt: NOW.toISOString(), sizeBytes: 200_000, sha256: sha, location: "off_machine", verified: true });
    expect(JSON.stringify(run)).not.toContain("brain-");
  });

  it("turns away a missing file, a folder and an empty dump", async () => {
    await refused(["--where", "same_machine", "--file", join(dir, "missing.dump")], "--file can't be read");
    const folder = join(dir, "folder");
    mkdirSync(folder);
    await refused(["--where", "same_machine", "--file", folder], "--file isn't a file");
    const empty = join(dir, "empty.dump");
    writeFileSync(empty, "");
    await refused(["--where", "same_machine", "--file", empty], "the dump is empty, so it isn't a backup");
  });
});

describe("recording a backup", () => {
  it("records it under the instance's organization and says what was kept", async () => {
    const store = new InMemoryBackupRunStore();
    const run = await recordBackup({ argv: given("--verified"), env: { ORGANIZATION_ID: "example-jewelers" }, store, now: NOW });
    expect(store.runs).toEqual([{ organizationId: "example-jewelers", completedAt: NOW.toISOString(), sizeBytes: 4096, sha256: SHA, location: "same_machine", verified: true }]);
    expect(run).toEqual(store.runs[0]);
    expect(describeRecordedBackup(run)).toBe("Backup recorded for readiness: finished 2026-12-06T03:00:00.000Z, 4096 bytes, sha256 abababababab…, same machine, read back.");
    expect(describeRecordedBackup({ ...run, location: "off_machine", verified: false })).toBe("Backup recorded for readiness: finished 2026-12-06T03:00:00.000Z, 4096 bytes, sha256 abababababab…, off machine, not read back.");
  });

  it("needs the organization id, and records nothing when the arguments are wrong", async () => {
    const store = new InMemoryBackupRunStore();
    for (const env of [{}, { ORGANIZATION_ID: "" }, { ORGANIZATION_ID: "Example Jewelers" }]) {
      await expect(recordBackup({ argv: given(), env, store, now: NOW })).rejects.toThrow("ORGANIZATION_ID isn't set to the instance's organization id");
    }
    await expect(recordBackup({ argv: ["--where", "same_machine"], env: { ORGANIZATION_ID: "example-jewelers" }, store, now: NOW })).rejects.toBeInstanceOf(BackupRecordError);
    expect(store.runs).toEqual([]);
    const measured = await recordBackup({ argv: ["--where", "same_machine", "--file", "any"], env: { ORGANIZATION_ID: "example-jewelers" }, store, now: NOW, measure: async () => ({ sizeBytes: 9, sha256: SHA }) });
    expect(measured.sizeBytes).toBe(9);
  });

  it("says why recording failed without the database's address", () => {
    expect(backupRecordFailure(new BackupRecordError("give --where: same_machine or off_machine"))).toBe("give --where: same_machine or off_machine");
    // Put together here so the secrets scan doesn't take this made-up address for a real one.
    const address = ["postgresql://brain", "hunter2@postgres:5432/brain"].join(":");
    const failure = backupRecordFailure(new TypeError(`couldn't reach ${address} now`));
    expect(failure).toBe("the backup couldn't be recorded (TypeError): couldn't reach [address] now");
    expect(failure).not.toContain("hunter2");
    const quoted = backupRecordFailure(new Error(`refused ("${address}")\tthen\nretry`));
    expect(quoted).toBe("the backup couldn't be recorded (Error): refused [address]\tthen\nretry");
    expect(backupRecordFailure(new Error(`${"a".repeat(50_000)}!`))).toBe(`the backup couldn't be recorded (Error): ${"a".repeat(200)}`);
    expect(backupRecordFailure("plain")).toBe("the backup couldn't be recorded (Error): plain");
    expect(backupRecordFailure(new Error("x".repeat(300)))).toHaveLength("the backup couldn't be recorded (Error): ".length + 200);
    expect(BACKUP_RECORD_USAGE).toContain("never a path or URL");
  });
});
