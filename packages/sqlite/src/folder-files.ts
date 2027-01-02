/**
 * The checked copy of all the files of a folder. A service can write to its databases during the copy. A database goes
 * through `snapshot`, and each other file goes byte for byte.
 *
 * Each copy gets its check under a temporary name that ends in `.part`. Only a good copy gets the name of its file. Thus a
 * bad copy does not get a right name, also when the program stops during the copy. Such a stop can leave a `.part` file.
 *
 * @packageDocumentation
 */
import { errorMessage } from "@mark1russell7/text";
import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { openDatabase } from "./database.ts";
import { sqliteFault, systemCode } from "./faults.ts";
import { COPY_BUSY_TIMEOUT_MS, databaseFacts, fileKind, inUse, nameInUse, NO_TELEMETRY, type CopyDatabasesOptions } from "./folder-copy.ts";
import type { FileCopy, FolderCopy } from "./folder-facts.ts";
import { withReadDescriptor } from "./read-descriptor.ts";
import { snapshot, syncFolder } from "./recovery.ts";

/** The count of bytes that one read of a file takes. */
const CHUNK_BYTES = 1 << 20;

/** The names of the files that belong to an open database: `<name>-wal`, `<name>-shm` and `<name>-journal`. */
const COMPANION = /^(.+)-(?:wal|shm|journal)$/;

/** The entries at the top of a folder. */
interface Entries {
  readonly files: readonly { readonly name: string; readonly kind: FileCopy["kind"] }[];
  readonly skipped: readonly string[];
}

/**
 * This function reads the entries of a folder in alphabetical sequence. The copy of a database has the rows of its
 * companions, so they are not in the lists. A file that went away after the read of the names is not in the lists.
 */
function entriesOf(folder: string): Entries {
  const all = readdirSync(folder, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  const files = all
    .filter((entry) => entry.isFile())
    .map(({ name }) => ({ name, found: fileKind(join(folder, name)) }))
    .filter(({ found }) => found !== "gone")
    // A file that does not open is a `file`, so its copy gives the error a record
    .map(({ name, found }) => ({ name, kind: found === "database" ? ("database" as const) : ("file" as const) }));
  const databases = new Set(files.filter(({ kind }) => kind === "database").map(({ name }) => name));
  return {
    files: files.filter(({ name, kind }) => kind === "database" || !databases.has(COMPANION.exec(name)?.[1] ?? "")),
    skipped: all.filter((entry) => !entry.isFile()).map(({ name }) => name),
  };
}

/** This function reads up to `length` bytes at a position, and gives the count that it got. The count is smaller only at the end of the file. */
function readAt(file: number, buffer: Buffer, length: number, position: number): number {
  let got = 0;
  while (got < length) {
    const count = readSync(file, buffer, got, length - got, position + got);
    if (count === 0) break;
    got += count;
  }
  return got;
}

/**
 * This function copies the bytes that a file has at the start of the copy, and then compares them with the file again. A
 * program can thus append to the file during the copy. A different change gives an error, because the copy can have parts
 * of two states.
 */
function copyBytes(source: string, target: string): number {
  return withReadDescriptor(source, (input) => {
    const { size, mode } = fstatSync(input);
    // The rights of the owner stay, and no other person gets rights
    const output = openSync(target, "wx+", (mode & 0o700) | 0o600);
    try {
      const buffer = Buffer.alloc(Math.min(CHUNK_BYTES, Math.max(size, 1)));
      const again = Buffer.alloc(buffer.length);
      const chunks = function* (): Generator<{ readonly at: number; readonly length: number }> {
        for (let at = 0; at < size; at += buffer.length) yield { at, length: Math.min(buffer.length, size - at) };
      };
      for (const { at, length } of chunks()) {
        if (readAt(input, buffer, length, at) !== length) throw new Error("The file got shorter during the copy.");
        for (let done = 0; done < length; ) done += writeSync(output, buffer, done, length - done, at + done);
      }
      fsyncSync(output);
      for (const { at, length } of chunks()) {
        const same = readAt(input, buffer, length, at) === length && readAt(output, again, length, at) === length && buffer.compare(again, 0, length, 0, length) === 0;
        if (!same) throw new Error("The file changed during the copy, so the copy can have parts of two states.");
      }
      return size;
    } finally {
      closeSync(output);
    }
  });
}

/** This function removes the temporary file of a bad copy, and gives the problem. A file that stays goes into the text of the problem. */
function withoutTemporary(path: string, problem: string): string {
  try {
    rmSync(path, { force: true });
    return problem;
  } catch (error) {
    return `${problem} The temporary file ${path} stays: ${errorMessage(error)}`;
  }
}

/** This function makes the copy of one file with `write`, and gives the copy the name of the file when its record has no problem. An error goes into the record. */
function copyOne(to: string, name: string, kind: FileCopy["kind"], write: (temporary: string) => Omit<FileCopy, "name" | "kind" | "code">): FileCopy {
  const temporary = `${name}.${randomUUID().slice(0, 8)}.part`;
  try {
    const record = { ...write(temporary), name, kind, code: null };
    if (record.problem !== null) return { ...record, problem: withoutTemporary(join(to, temporary), record.problem) };
    // Two names can be one name in the target, and a different program can make a file there during the copy
    const there = kind === "database" ? nameInUse(to, name) : existsSync(join(to, name)) ? name : undefined;
    if (there !== undefined) throw inUse(there, to);
    renameSync(join(to, temporary), join(to, name));
    return record;
  } catch (error) {
    return { name, kind, bytes: 0, problem: withoutTemporary(join(to, temporary), errorMessage(error)), fault: sqliteFault(error)?.kind ?? null, code: systemCode(error) ?? null, rows: {} };
  }
}

/**
 * This function copies each file at the top of a folder to a different folder, checks each copy, and gives one record for
 * each file. Use it to move the full state of a service that runs. `copyDatabases` takes the databases only.
 *
 * - A database gets a copy as in `copyDatabases`: one consistent state with the rows of its WAL file. The check reads the
 *   integrity and the count of rows of each table in one read transaction. The `-wal`, `-shm` and `-journal` files of a
 *   database get no copy, because a snapshot does not need them.
 * - Each other file gets a copy of its bytes, also a settings file with a key. A program can append to such a file during
 *   the copy. A different change gives the record a problem.
 * - A file with a problem does not stop the function. The result is then not `ok`, and the target has no file with that name.
 * - The function replaces no file. It throws before the first copy when the target has a file with one of the names. An
 *   old `-wal`, `-shm` or `-journal` file of a database in the target also stops it. A file
 *   that gets such a name during the copy gives the record a problem.
 * - A new target folder and each copy have rights for the owner only. Windows does not use these rights.
 *
 * The function does not go into folders and does not follow links. Their names are in `skipped`. The states of two files can
 * be from different times. The function is synchronous. It holds the event loop, so start it in a program of its own.
 *
 * @param from - The path of the folder of the service.
 * @param to - The path of the target folder.
 * @param options - The wait for a lock and the telemetry of the copy.
 */
export function copyFolder(from: string, to: string, options: CopyDatabasesOptions = {}): FolderCopy {
  const telemetry = options.telemetry ?? NO_TELEMETRY;
  const busyTimeoutMs = options.busyTimeoutMs ?? COPY_BUSY_TIMEOUT_MS;
  const files: FileCopy[] = [];
  let skipped: readonly string[] = [];

  const copyDatabase = (name: string): FileCopy =>
    copyOne(to, name, "database", (temporary) => {
      const db = openDatabase(join(from, name), { readOnly: true, busyTimeoutMs });
      try {
        snapshot(db, join(to, temporary), { mode: 0o600 });
      } finally {
        db.close();
      }
      return databaseFacts(to, temporary);
    });
  const copyFile = (name: string): FileCopy =>
    copyOne(to, name, "file", (temporary) => ({ bytes: copyBytes(join(from, name), join(to, temporary)), problem: null, fault: null, rows: {} }));

  telemetry.folder("copy", () => {
    const entries = entriesOf(from);
    skipped = entries.skipped;
    mkdirSync(to, { recursive: true, mode: 0o700 });
    for (const { name, kind } of entries.files) {
      const there = kind === "database" ? nameInUse(to, name) : existsSync(join(to, name)) ? name : undefined;
      if (there !== undefined) throw inUse(there, to);
    }
    for (const { name, kind } of entries.files) {
      if (kind === "database") {
        // The telemetry gives back the result of the work, and its type has only the facts
        telemetry.database("copy", () => {
          const record = copyDatabase(name);
          files.push(record);
          return record;
        });
      } else {
        files.push(telemetry.file === undefined ? copyFile(name) : telemetry.file("copy", () => copyFile(name)));
      }
    }
    syncFolder(to);
    return files;
  });
  return { ok: files.every(({ problem }) => problem === null), files, skipped };
}
