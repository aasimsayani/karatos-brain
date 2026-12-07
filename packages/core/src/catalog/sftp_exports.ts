import type { ConnectorCatalogEntry } from "../integrations.js";

/** The catalog fields this connector sets: what it is now that it's built, and what it gives the business. */
export default {
  status: "built",
  note: "Picks up scheduled export files from an SFTP server, read-only, with the server's host key pinned, and reads them with the POS, tray count or EDI file reader. Plain FTP is not supported",
  settings: ["SFTP_EXPORTS_HOST", "SFTP_EXPORTS_USERNAME", "SFTP_EXPORTS_HOST_KEY_SHA256", "SFTP_EXPORTS_DIR"],
  signIn: [["SFTP_EXPORTS_PRIVATE_KEY"], ["SFTP_EXPORTS_PASSWORD"]],
  capabilities: [
    "Reads the exports a POS with no API sends to an SFTP server each night, with no one moving files by hand",
    "Turns each export into the same sales, stock, customer and repair records as a CSV dropped in a folder",
    "Reads each file once: an unchanged file isn't downloaded again, and a changed one is read again without counting a row twice",
    "Sets aside a file it can't read, by name and reason, and carries on with the rest",
    "Won't connect when the server isn't the one it was set up with, before sending any password or key",
    "Read-only: KaratOS only lists and downloads the files and never deletes, renames or moves one",
  ],
} satisfies ConnectorCatalogEntry;
