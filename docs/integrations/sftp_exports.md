### Scheduled exports over SFTP

Some jewelry POS systems have no API: the only way their data leaves is a scheduled export, a set of CSV files the system (or its vendor) sends to an SFTP server every night. This connector picks those files up from the server and reads each one with the file reader that already reads the same export from a local folder: the [POS reader](#inventory-and-pos-systems), the [tray count reader](#rfid-and-barcode-tray-counts) or the [EDI reader](#edi-with-retail-partners). The events are the same, with the same keys, so an export reads the same whichever way it arrives.

It is read-only. It lists one folder and downloads the files whose names match one pattern. It never uploads, deletes, renames or moves a file, and the session it opens has no way to: files are opened with the read flag only. Deleting, renaming and moving a file once it is read are declared as `sftp_exports:delete_file`, `sftp_exports:rename_file` and `sftp_exports:move_file` so the write gate turns them down and audits them; nothing calls them. Ask for a server user that can only read the folder anyway.

| Setting | What it is |
| --- | --- |
| `SFTP_EXPORTS_HOST` | The server's host name or IP address, with no `sftp://` and no port |
| `SFTP_EXPORTS_PORT` | Optional. 22 unless set |
| `SFTP_EXPORTS_USERNAME` | The server user KaratOS signs in as |
| `SFTP_EXPORTS_HOST_KEY_SHA256` | The server's host key fingerprint, `SHA256:` and 43 characters, as `ssh-keygen -lf` prints it |
| `SFTP_EXPORTS_PRIVATE_KEY` | Secret. An OpenSSH or PEM private key, as is or base64-encoded on one line. Preferred |
| `SFTP_EXPORTS_KEY_PASSPHRASE` | Secret, optional. The key's passphrase, when it has one |
| `SFTP_EXPORTS_PASSWORD` | Secret, optional. Only when the server takes no key; ignored when a key is set |
| `SFTP_EXPORTS_DIR` | The folder on the server, as a full path such as `/exports`. Folders inside it aren't read |
| `SFTP_EXPORTS_PATTERN` | Optional. Which files to read: `*` is any characters and `?` one, matched against the whole name, case sensitive. `*.csv` unless set |
| `SFTP_EXPORTS_READER` | Optional. `inventory_pos` (the default), `rfid_counts` or `edi_x12`. That reader's own settings apply, such as `POS_MAPPING_PROFILE` |
| `SFTP_EXPORTS_MAX_FILE_MB` | Optional. The biggest file read, 50 MB unless set, at most 1024 |
| `SFTP_EXPORTS_MAX_RUN_MB` | Optional. How much one sync downloads, 500 MB unless set, at most 10240 |

The secrets are read from the environment by these names, like every other setting; see [secrets](../secrets.md). Errors name the setting that is wrong and never its value, and the logs never carry a key, a passphrase or a password.

**Why SFTP and not FTP.** Plain FTP sends the user name, the password and every file in clear text, and it has no way to prove the server is the one you meant to reach. Anyone on the path between the store's server and the instance could read the store's sales and customers, take the password, or hand KaratOS made-up files. FTPS (FTP over TLS) fixes the first part but is rarely set up well and needs extra firewall ports. SFTP runs over SSH: one encrypted connection, and a host key that can be pinned. If a POS can only send to an FTP server, ask its vendor or the store's IT for SFTP; most export services offer it.

**The host key.** `SFTP_EXPORTS_HOST_KEY_SHA256` pins the server. Before any key or password is sent, the server's host key is hashed and compared; on a mismatch the connection is dropped and the sync fails with both fingerprints named (they are public), so a server that was replaced, or someone in the middle, gets nothing. Get the fingerprint from whoever runs the server. `ssh-keyscan -p <port> <host> | ssh-keygen -lf -` prints it too, but check that against the server's owner before trusting it: it is only as trustworthy as the network it ran on. A server that changes its key on purpose needs the setting changed.

**What it reads.** Every sync opens one session, lists the folder and keeps the regular files whose names match the pattern (not folders, links or names starting with a dot), oldest first, then by name. For each file the checkpoint holds the size, modification time and SHA-256 of the version last read:

- A file with the same name, size and time is skipped without being downloaded.
- Any other is downloaded and hashed. If its SHA-256 is the one last read (the file was only touched), nothing is read and the new time is noted.
- Otherwise it is read from the top by the reader. Rows it already stored come back as duplicates; new and changed rows are stored.

The historical import and incremental syncs are the same loop, so the first sync reads every matching file on the server. Files that leave the server drop out of the checkpoint. Changing the server, folder, pattern or reader starts the checkpoint over; what was stored already comes back as duplicates. A file whose content changes while its size and modification time stay exactly the same isn't seen as changed; exports that rewrite a file always move its time.

**Interruptions and retries.** Each batch's checkpoint also holds the file being read and how many of its events are stored. When the connection drops, the server times out or a download fails part way, runSync starts the connector again from the last checkpoint (three tries, with backoff), and an interrupted file goes on from where it stopped if its content is the same, or from the top if it changed. The session sends a keepalive every 15 seconds and gives up after three missed ones, and a server that doesn't answer within 20 seconds of connecting counts as down. A wrong host key or a rejected sign-in fails the same way and is reported with the setting to check.

**Files it can't read.** A file the reader can't parse (a broken quote, a missing required column, an X12 envelope that doesn't add up), a matching file the reader doesn't take (a name no POS profile pattern matches), and a file over `SFTP_EXPORTS_MAX_FILE_MB` each become one `sftp_exports.file_not_read` event with only the file name and the reason, and no time, so the pipeline dead-letters it. The file's contents are never put in the dead letter. The rest of the folder is read as usual. A dead-lettered file is tried again only when it changes. Rows the reader can read but that fail a department's checks are dead-lettered one by one, as with a local folder.

**Size caps.** A file bigger than `SFTP_EXPORTS_MAX_FILE_MB` is dead-lettered without being downloaded, going by its listed size; a file that grows past the cap while downloading is stopped just past it. Once a sync has downloaded `SFTP_EXPORTS_MAX_RUN_MB`, it stops before the next file and leaves the rest to the next sync, so a server holding years of exports is read over a few runs. One file is always read, so a file bigger than the run cap (but under the file cap) isn't stuck.

**Files being written.** A file is read as it is when listed. If the POS writes the export in place, a sync can catch it half written: that version is read (or dead-lettered), and the finished file is read again once its size or time moves. Exports that upload under a temporary name and rename when done (`.part`, `.tmp`) avoid this; keep the pattern narrow enough to leave the temporary names out.

**Library.** The connection uses [ssh2](https://github.com/mscdex/ssh2) (MIT). Its optional native crypto addon isn't built in the Docker images (`npm ci --ignore-scripts`, optional dependencies pruned), so it runs on Node's own crypto. Its dependency bcrypt-pbkdf (BSD-3-Clause) uses tweetnacl, which is public domain (Unlicense), to read passphrase-protected OpenSSH keys.

**Testing.** No network: the tests run ssh2's own server mode inside the test process on 127.0.0.1, serving synthetic exports from memory and refusing (and recording) every request that would change the server. They cover signing in with a key and with a password, a wrong password, a host key that doesn't match (no sign-in is attempted), an unreachable server, a connection dropped mid-download and resumed, the per-file and per-run caps, files that are unchanged, touched, changed or gone, unreadable and unrecognized files, the write gate refusing all three writes, and the factory syncing end to end from its settings.
