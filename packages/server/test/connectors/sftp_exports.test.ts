import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { runSync } from "@karatos/core";
import { TEST_ORG, testPipeline } from "@karatos/connector-testkit";
import { keyPair, startSftpStub, type SftpStub } from "../../../connectors/test/sftp-server.js";
import { buildsFromSettings, skipReason } from "../connector-harness.js";

// Made in the test, so no key sits in the repository.
const privateKey = () => generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const FINGERPRINT = `SHA256:${"A".repeat(43)}`;
const base = () => ({
  SFTP_EXPORTS_HOST: "sftp.example.test",
  SFTP_EXPORTS_USERNAME: "karatos-read",
  SFTP_EXPORTS_HOST_KEY_SHA256: FINGERPRINT,
  SFTP_EXPORTS_DIR: "/exports",
  SFTP_EXPORTS_PRIVATE_KEY: privateKey(),
});

const stubs: SftpStub[] = [];
afterEach(async () => {
  await Promise.all(stubs.splice(0).map((s) => s.close()));
});

describe("the SFTP exports factory", () => {
  it("needs the server, user, pinned key, folder and a key or password, and never names a value", () => {
    expect(skipReason("sftp_exports", {})).toBe("missing SFTP_EXPORTS_HOST, SFTP_EXPORTS_USERNAME, SFTP_EXPORTS_HOST_KEY_SHA256, SFTP_EXPORTS_DIR, SFTP_EXPORTS_PRIVATE_KEY");
    const { SFTP_EXPORTS_PRIVATE_KEY: key, ...noKey } = base();
    const reason = skipReason("sftp_exports", { ...noKey, SFTP_EXPORTS_KEY_PASSPHRASE: "pp-test-value" });
    expect(reason).toBe("missing SFTP_EXPORTS_PRIVATE_KEY");
    expect(reason).not.toContain("pp-test-value");
    expect(skipReason("sftp_exports", { ...noKey, SFTP_EXPORTS_PASSWORD: "pw-test-value" })).toBeNull();
    expect(skipReason("sftp_exports", { ...noKey, SFTP_EXPORTS_PRIVATE_KEY: key })).toBeNull();
  });

  it("builds the connector with a key or a password, for each reader", async () => {
    await buildsFromSettings("sftp_exports", base());
    const { SFTP_EXPORTS_PRIVATE_KEY: _, ...noKey } = base();
    await buildsFromSettings("sftp_exports", { ...noKey, SFTP_EXPORTS_PASSWORD: "pw-test-value", SFTP_EXPORTS_PORT: "2222", SFTP_EXPORTS_PATTERN: "sales_*.csv" });
    await buildsFromSettings("sftp_exports", { ...base(), SFTP_EXPORTS_KEY_PASSPHRASE: "pp", SFTP_EXPORTS_MAX_FILE_MB: "1024", SFTP_EXPORTS_MAX_RUN_MB: "10240" });
    for (const reader of ["inventory_pos", "rfid_counts", "edi_x12"]) await buildsFromSettings("sftp_exports", { ...base(), SFTP_EXPORTS_READER: reader });
    await buildsFromSettings("sftp_exports", { ...base(), SFTP_EXPORTS_READER: "rfid_counts", RFID_COUNTS_DATE_ORDER: "dmy", RFID_COUNTS_UTC_OFFSET: "-05:00" });
  });

  it("stops on a setting it can't use, naming it and never its value", async () => {
    const bad: [Record<string, string>, string][] = [
      [{ SFTP_EXPORTS_READER: "bank_statements" }, "SFTP_EXPORTS_READER must be inventory_pos, rfid_counts, edi_x12"],
      [{ SFTP_EXPORTS_MAX_FILE_MB: "0" }, "SFTP_EXPORTS_MAX_FILE_MB must be a whole number of megabytes from 1 to 1024"],
      [{ SFTP_EXPORTS_MAX_FILE_MB: "1025" }, "SFTP_EXPORTS_MAX_FILE_MB"],
      [{ SFTP_EXPORTS_MAX_FILE_MB: "1.5" }, "SFTP_EXPORTS_MAX_FILE_MB"],
      [{ SFTP_EXPORTS_MAX_RUN_MB: "10241" }, "SFTP_EXPORTS_MAX_RUN_MB must be a whole number of megabytes from 1 to 10240"],
      [{ SFTP_EXPORTS_PORT: "22a" }, "SFTP_EXPORTS_PORT must be a whole number from 1 to 65535"],
      [{ SFTP_EXPORTS_PORT: "70000" }, "SFTP_EXPORTS_PORT"],
      [{ SFTP_EXPORTS_PORT: "0x16" }, "SFTP_EXPORTS_PORT"],
      [{ SFTP_EXPORTS_PORT: "2e1" }, "SFTP_EXPORTS_PORT"],
      [{ SFTP_EXPORTS_HOST: "sftp://secret-host.example.test" }, "SFTP_EXPORTS_HOST"],
      [{ SFTP_EXPORTS_HOST_KEY_SHA256: "secret-fingerprint" }, "SFTP_EXPORTS_HOST_KEY_SHA256"],
      [{ SFTP_EXPORTS_PRIVATE_KEY: "secret-not-a-key" }, "SFTP_EXPORTS_PRIVATE_KEY is not a private key"],
      [{ SFTP_EXPORTS_DIR: "secret-relative" }, "SFTP_EXPORTS_DIR"],
      [{ SFTP_EXPORTS_PATTERN: "secret/*.csv" }, "SFTP_EXPORTS_PATTERN"],
      [{ SFTP_EXPORTS_READER: "rfid_counts", RFID_COUNTS_DATE_ORDER: "md" }, "RFID_COUNTS_DATE_ORDER must be mdy, dmy or ymd"],
      [{ SFTP_EXPORTS_READER: "rfid_counts", RFID_COUNTS_UTC_OFFSET: "EST" }, "utcOffset must be Z or an offset"],
    ];
    for (const [over, message] of bad) {
      const error = await buildsFromSettings("sftp_exports", { ...base(), ...over }).catch((e: unknown) => e);
      expect(error, message).toBeInstanceOf(Error);
      expect((error as Error).message).toContain(message);
      expect((error as Error).message).not.toContain("secret");
    }
  });

  it("syncs POS exports from an SFTP server end to end", async () => {
    const user = keyPair();
    const t = Date.parse("2026-01-08T09:00:00Z") / 1000;
    const stub = await startSftpStub({
      username: "karatos-read",
      publicKey: user.public,
      files: { "items.csv": { data: "SKU,Title,Cost,Retail Price,Quantity\nSKU-TEST-0001,Test chain,$100.00,$250.00,1", mtime: t } },
    });
    stubs.push(stub);
    const connector = await buildsFromSettings("sftp_exports", {
      ...base(),
      SFTP_EXPORTS_HOST: "127.0.0.1",
      SFTP_EXPORTS_PORT: String(stub.port),
      SFTP_EXPORTS_HOST_KEY_SHA256: stub.hostKeyFingerprint,
      SFTP_EXPORTS_PRIVATE_KEY: Buffer.from(user.private).toString("base64"),
    });
    const { memory, pipeline } = testPipeline();
    const report = await runSync({ connector, mode: "historical", pipeline, memory, organizationId: TEST_ORG, sleep: async () => {} });
    expect(report).toMatchObject({ ingested: 1, deadLettered: 0 });
    expect(memory.events[0]).toMatchObject({ source: "sftp_exports", type: "inventory.received" });
    expect(stub.writes).toEqual([]);
  });
});
