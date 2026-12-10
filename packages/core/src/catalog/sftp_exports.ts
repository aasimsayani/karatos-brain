import type { ConnectorCatalogEntry } from "../integrations.js";

/** The catalog fields this connector sets: what it is now that it's built, and what it gives the business. */
export default {
  status: "built",
  note: "Picks up scheduled export files from an SFTP server, with its host key pinned, or an FTPS server, with its certificate checked and the data channel encrypted, read-only, from one folder or the folders inside it, and reads them with the POS, tray count or EDI file reader. Plain FTP is not supported",
  settings: ["SFTP_EXPORTS_HOST", "SFTP_EXPORTS_USERNAME", "SFTP_EXPORTS_DIR"],
  // SFTP: the pinned host key and a key or password. FTPS: the protocol named, and a password.
  signIn: [
    ["SFTP_EXPORTS_HOST_KEY_SHA256", "SFTP_EXPORTS_PRIVATE_KEY"],
    ["SFTP_EXPORTS_HOST_KEY_SHA256", "SFTP_EXPORTS_PASSWORD"],
    ["SFTP_EXPORTS_PROTOCOL", "SFTP_EXPORTS_PASSWORD"],
  ],
  capabilities: [
    "Reads the exports a POS with no API sends to an SFTP or FTPS server each night, with no one moving files by hand",
    "Reads one folder, or the folders inside it too, such as one per store",
    "Turns each export into the same sales, stock, customer and repair records as a CSV dropped in a folder",
    "Reads each file once: an unchanged file isn't downloaded again, and a changed one is read again without counting a row twice",
    "Sets aside a file it can't read, by name and reason, and carries on with the rest",
    "Won't connect when the server isn't the one it was set up with, before sending any password or key, and never over plain FTP",
    "Read-only: KaratOS only lists and downloads the files and never deletes, renames or moves one",
  ],
} satisfies ConnectorCatalogEntry;
