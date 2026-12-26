import {
  checkFtpsServer,
  checkSftpServer,
  ediX12Connector,
  exportProtocol,
  ftpsSession,
  fileConnectorReader,
  inventoryPosConnector,
  memoryFileSource,
  recursiveSetting,
  resolvePosProfile,
  rfidCountsConnector,
  sftpExportsConnector,
  ssh2Session,
  type ExportReader,
  type SftpSession,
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
    const customerKey = setting(env, "CUSTOMER_REF_KEY");
    return fileConnectorReader(id, (source) => inventoryPosConnector({ source, profile, ...(customerKey ? { customerKey } : {}) }));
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

/** How to reach the server SFTP_EXPORTS_PROTOCOL names, checked now, and the name the checkpoint keeps for it. */
function serverFor(env: Env): { connect: () => Promise<SftpSession>; server: string } {
  const protocol = exportProtocol(setting(env, "SFTP_EXPORTS_PROTOCOL"));
  const port = setting(env, "SFTP_EXPORTS_PORT");
  if (port !== undefined && !/^[0-9]{1,5}$/.test(port)) throw new Error("SFTP_EXPORTS_PORT must be a whole number from 1 to 65535");
  const host = setting(env, "SFTP_EXPORTS_HOST")!;
  const username = setting(env, "SFTP_EXPORTS_USERNAME")!;
  if (protocol !== "sftp") {
    const certSha256 = setting(env, "SFTP_EXPORTS_TLS_CERT_SHA256");
    const ca = setting(env, "SFTP_EXPORTS_TLS_CA");
    const ftps = {
      host,
      ...(port !== undefined ? { port: Number(port) } : {}),
      username,
      password: env.SFTP_EXPORTS_PASSWORD ?? "",
      implicit: protocol === "ftps_implicit",
      ...(ca !== undefined ? { ca } : {}),
      ...(certSha256 !== undefined ? { certSha256 } : {}),
    };
    // Checked now, so a wrong setting is reported when the sync is set up rather than at the first connection.
    const checked = checkFtpsServer(ftps);
    return { connect: () => ftpsSession(ftps), server: `${protocol}://${checked.username}@${checked.host}:${checked.port}` };
  }
  const server = {
    host,
    ...(port !== undefined ? { port: Number(port) } : {}),
    username,
    hostKeySha256: setting(env, "SFTP_EXPORTS_HOST_KEY_SHA256") ?? "",
    ...(env.SFTP_EXPORTS_PRIVATE_KEY?.trim() ? { privateKey: env.SFTP_EXPORTS_PRIVATE_KEY } : {}),
    ...(env.SFTP_EXPORTS_KEY_PASSPHRASE ? { passphrase: env.SFTP_EXPORTS_KEY_PASSPHRASE } : {}),
    ...(env.SFTP_EXPORTS_PASSWORD ? { password: env.SFTP_EXPORTS_PASSWORD } : {}),
  };
  checkSftpServer(server);
  // Kept as it was before FTPS, so existing checkpoints carry on.
  return { connect: () => ssh2Session(server), server: `${server.username}@${server.host}:${server.port ?? 22}` };
}

/** SFTP_EXPORTS_PROTOCOL, or sftp when it is unset or not one this reads (make reports that). */
const protocolOf = (env: Env) => {
  try {
    return exportProtocol(setting(env, "SFTP_EXPORTS_PROTOCOL"));
  } catch {
    return "sftp";
  }
};

export default {
  // SFTP: the pinned host key and a private key, or a password when the server takes no key. FTPS: a password.
  needs: (env) =>
    protocolOf(env) === "sftp"
      ? [
          ...missing(env, ["SFTP_EXPORTS_HOST", "SFTP_EXPORTS_USERNAME", "SFTP_EXPORTS_HOST_KEY_SHA256", "SFTP_EXPORTS_DIR"]),
          ...(setting(env, "SFTP_EXPORTS_PASSWORD") ? [] : missing(env, ["SFTP_EXPORTS_PRIVATE_KEY"])),
        ]
      : missing(env, ["SFTP_EXPORTS_HOST", "SFTP_EXPORTS_USERNAME", "SFTP_EXPORTS_DIR", "SFTP_EXPORTS_PASSWORD"]),
  make: async (env) => {
    const { connect, server } = serverFor(env);
    return sftpExportsConnector({
      connect,
      server,
      directory: setting(env, "SFTP_EXPORTS_DIR")!,
      ...(setting(env, "SFTP_EXPORTS_PATTERN") !== undefined ? { pattern: setting(env, "SFTP_EXPORTS_PATTERN")! } : {}),
      recursive: recursiveSetting(setting(env, "SFTP_EXPORTS_RECURSIVE")),
      reader: await readerFor(env),
      maxFileBytes: megabytes(env, "SFTP_EXPORTS_MAX_FILE_MB", 50, 1024),
      maxRunBytes: megabytes(env, "SFTP_EXPORTS_MAX_RUN_MB", 500, 10240),
    });
  },
} satisfies ConnectorFactory;
