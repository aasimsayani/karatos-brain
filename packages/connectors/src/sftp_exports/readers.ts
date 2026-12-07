import type { Connector } from "@karatos/core";
import type { FileSource, SourceFile } from "../files/source.js";

/**
 * What turns one downloaded export into events: one of the existing file
 * connectors, run over a folder holding only that file. So an export read
 * from SFTP becomes exactly the events the same export would from a local
 * folder, with the same keys, and a file in both places is stored once per
 * connector.
 */
export interface ExportReader {
  /** The file connector doing the reading, by catalog id, such as inventory_pos. */
  readonly id: string;
  /** The file's events. Throws ExportNotReadError when the connector doesn't take a file of that name, or its own error when it can't parse it. */
  events(file: SourceFile, bytes: Uint8Array): Promise<unknown[]>;
}

export class ExportNotReadError extends Error {
  constructor(reader: string) {
    super(`the ${reader} reader doesn't read files named like this`);
    this.name = "ExportNotReadError";
  }
}

/**
 * A reader from a file connector's constructor. The connector sees one file
 * and no checkpoint, so it reads all of it; if it never opens the file, its
 * name isn't one it reads (a POS profile's patterns, say), and that is said
 * rather than read as an empty export.
 */
export function fileConnectorReader(id: string, make: (source: FileSource) => Connector): ExportReader {
  return {
    id,
    async events(file, bytes) {
      let opened = false;
      const only = (name: string) => {
        if (name !== file.name) throw new Error(`no file named ${name}`);
        opened = true;
      };
      const source: FileSource = {
        list: async () => [{ name: file.name, modifiedAt: file.modifiedAt }],
        read: async (name) => (only(name), new TextDecoder().decode(bytes)),
        readBytes: async (name) => (only(name), bytes),
      };
      const events: unknown[] = [];
      for await (const batch of make(source).historicalImport({ organizationId: "sftp_exports", cursor: null })) events.push(...batch.events);
      if (!opened) throw new ExportNotReadError(id);
      return events;
    },
  };
}
