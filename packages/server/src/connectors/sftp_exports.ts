import {
  checkSftpServer,
  ediX12Connector,
  fileConnectorReader,
  inventoryPosConnector,
  memoryFileSource,
  resolvePosProfile,
  rfidCountsConnector,
  sftpExportsConnector,
  ssh2Session,
  type ExportReader,
} from "@karatos/connectors";
import { missing, setting, type ConnectorFactory, type Env } from "../connector-factory.js";

const READERS = ["inventory_pos", "rfid_counts", "edi_x12"] as const;
const DATE_ORDERS = ["mdy", "dmy", "ymd"] as const;
const MB = 1024 * 1024;

/** A whole number of megabytes from 1 to max, or the default when unset. */
function megabytes(env: Env, name: string, fallback: number, max: number): number {
  const value = setting(env, name);
  if (value === undefined) return fallback * MB;
  const n = /^[0-9]{1,6}$/.test(value) ? Number(value) : NaN;
  if (!(n >= 1 && n <= max)) throw new Error(`${name} must be a whole number of megabytes from 1 to ${max}`);
  return n * MB;
}

/** The existing file reader SFTP_EXPORTS_READER names, built from that reader's own settings. */
async function readerFor(env: Env): Promise<ExportReader> {
  const id = setting(env, "SFTP_EXPORTS_READER") ?? "inventory_pos";
  if (id === "inventory_pos") {
    const profile = await resolvePosProfile(env.POS_MAPPING_PROFILE);
    return fileConnectorReader(id, (source) => inventoryPosConnector({ source, profile }));
  }
  if (id === "rfid_counts") {
    const dateOrder = DATE_ORDERS.find((o) => o === (setting(env, "RFID_COUNTS_DATE_ORDER") ?? "mdy"));
    if (!dateOrder) throw new Error("RFID_COUNTS_DATE_ORDER must be mdy, dmy or ymd");
    const utcOffset = setting(env, "RFID_COUNTS_UTC_OFFSET") ?? "Z";
    // Built once now so a bad offset stops the setup instead of dead-lettering every file.
    rfidCountsConnector({ source: memoryFileSource({}), dateOrder, utcOffset });
    return fileConnectorReader(id, (source) => rfidCountsConnector({ source, dateOrder, utcOffset }));
  }
  if (id === "edi_x12") return fileConnectorReader(id, (source) => ediX12Connector({ source }));
  throw new Error(`SFTP_EXPORTS_READER must be ${READERS.join(", ")}`);
}

export default {
  // A private key, or a password when the server takes no key.
  needs: (env) => [
    ...missing(env, ["SFTP_EXPORTS_HOST", "SFTP_EXPORTS_USERNAME", "SFTP_EXPORTS_HOST_KEY_SHA256", "SFTP_EXPORTS_DIR"]),
    ...(setting(env, "SFTP_EXPORTS_PASSWORD") ? [] : missing(env, ["SFTP_EXPORTS_PRIVATE_KEY"])),
  ],
  make: async (env) => {
    const port = setting(env, "SFTP_EXPORTS_PORT");
    if (port !== undefined && !/^[0-9]{1,5}$/.test(port)) throw new Error("SFTP_EXPORTS_PORT must be a whole number from 1 to 65535");
    const server = {
      host: setting(env, "SFTP_EXPORTS_HOST")!,
      ...(port !== undefined ? { port: Number(port) } : {}),
      username: setting(env, "SFTP_EXPORTS_USERNAME")!,
      hostKeySha256: setting(env, "SFTP_EXPORTS_HOST_KEY_SHA256")!,
      ...(env.SFTP_EXPORTS_PRIVATE_KEY?.trim() ? { privateKey: env.SFTP_EXPORTS_PRIVATE_KEY } : {}),
      ...(env.SFTP_EXPORTS_KEY_PASSPHRASE ? { passphrase: env.SFTP_EXPORTS_KEY_PASSPHRASE } : {}),
      ...(env.SFTP_EXPORTS_PASSWORD ? { password: env.SFTP_EXPORTS_PASSWORD } : {}),
    };
    // Checked now, so a wrong setting is reported when the sync is set up rather than at the first connection.
    checkSftpServer(server);
    return sftpExportsConnector({
      connect: () => ssh2Session(server),
      server: `${server.username}@${server.host}:${server.port ?? 22}`,
      directory: setting(env, "SFTP_EXPORTS_DIR")!,
      ...(setting(env, "SFTP_EXPORTS_PATTERN") !== undefined ? { pattern: setting(env, "SFTP_EXPORTS_PATTERN")! } : {}),
      reader: await readerFor(env),
      maxFileBytes: megabytes(env, "SFTP_EXPORTS_MAX_FILE_MB", 50, 1024),
      maxRunBytes: megabytes(env, "SFTP_EXPORTS_MAX_RUN_MB", 500, 10240),
    });
  },
} satisfies ConnectorFactory;
