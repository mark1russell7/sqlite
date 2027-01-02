/**
 * The checked copy of the databases of a folder. A copy goes to a different folder while other programs write to the
 * databases. Then a check reads each copy: the integrity of the file, and the count of rows of each table. Thus two
 * computers can compare the facts of a copy before and after its way.
 *
 * The functions find a database by the first bytes of its file. Thus a copy does not take a settings file or a key that
 * is in the same folder.
 *
 * @packageDocumentation
 */
import { errorMessage } from "@mark1russell7/text";
import { existsSync, mkdirSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { openDatabase } from "./database.ts";
import { sqliteFault, systemCode } from "./faults.ts";
import type { DatabaseFacts, FolderTelemetry } from "./folder-facts.ts";
import { withReadDescriptor } from "./read-descriptor.ts";
import { checkIntegrity, IntegrityError, snapshot } from "./recovery.ts";
import { readTransaction } from "./transaction.ts";

/** The first bytes of each SQLite database that has a page. */
const MAGIC = Buffer.from("SQLite format 3\0", "latin1");

/** The time in milliseconds that a copy or a check waits for the lock of a different connection, when the options give none. */
export const COPY_BUSY_TIMEOUT_MS: number = 10_000;

/** The options of `checkDatabases`. */
export interface CheckDatabasesOptions {
  /** This value is the time in milliseconds that the work on one database waits for a lock. The default is 10000. */
  readonly busyTimeoutMs?: number | undefined;
  /** This value gives telemetry to the check of the folder and of each database. The default is no telemetry. */
  readonly telemetry?: FolderTelemetry | undefined;
}

/** The options of `copyDatabases`. They are the options of `checkDatabases`. */
export type CopyDatabasesOptions = CheckDatabasesOptions;

/** The telemetry of a call with no telemetry: it does the work. */
export const NO_TELEMETRY: FolderTelemetry = { folder: (_operation, work) => work(), database: (_operation, work) => work() };

/** This function tells if a file starts with the first bytes of a SQLite database. It keeps the locks of this process. */
export function isDatabase(path: string): boolean {
  return withReadDescriptor(path, (file) => {
    const head = Buffer.alloc(MAGIC.length);
    return readSync(file, head, 0, head.length, 0) === head.length && head.equals(MAGIC);
  });
}

/** The kind of a file. `gone` is a file that is not there any more, and `no-read` is a file that this process cannot read. */
export type FileKind = "database" | "file" | "gone" | "no-read";

/** This function gives the kind of a file from its first bytes. It throws no error. */
export function fileKind(path: string): FileKind {
  try {
    return isDatabase(path) ? "database" : "file";
  } catch (error) {
    return systemCode(error) === "ENOENT" ? "gone" : "no-read";
  }
}

/** The ends of the names of the files that SQLite reads together with a database. */
export const COMPANIONS = ["-wal", "-shm", "-journal"] as const;

/**
 * This function gives the first name in a folder that stops the copy of a database. Such a name is the name of the
 * database or of its WAL, SHM or journal file. SQLite plays an old WAL or journal file into the new copy.
 */
export function nameInUse(folder: string, name: string): string | undefined {
  return ["", ...COMPANIONS].map((end) => name + end).find((file) => existsSync(join(folder, file)));
}

/** This function gives the error for a name that is in use in the target. */
export const inUse = (name: string, to: string): Error => new Error(`The file ${name} is already in ${to}. Give an empty folder, because the copy replaces no file.`);

/**
 * This function gives the names of the SQLite databases at the top of a folder, in alphabetical sequence. It reads the
 * first bytes of each file, so the name of a file does not matter. It follows no link, and it gives no empty file.
 * A file that this process cannot read is in the list, because it can be a database. `databaseFacts` tells its problem.
 *
 * A connection of this process to one of the files keeps its locks. But a worker thread can lose its locks
 * when it opens such a file during the call. So open no file of the folder in a worker thread in that time.
 *
 * @param folder - The path of the folder.
 */
export function databaseNames(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isFile() && ["database", "no-read"].includes(fileKind(join(folder, entry.name))))
    .map((entry) => entry.name)
    .sort();
}

/**
 * This function reads the facts of one database of a folder, on a read-only connection. A database that does not open or
 * does not pass its integrity check gives a problem, not an error. A file that is not there gives an error.
 *
 * The check and all the counts read one state, in one read transaction. Thus the counts agree with each other also while a
 * program writes to the database.
 *
 * The function also finds a file whose last page is not complete. The integrity check of SQLite does not find it.
 *
 * The rows of a virtual table are in its own tables, for example the tables of a text index. The facts have these tables,
 * and they do not have the virtual table.
 *
 * @param folder - The path of the folder.
 * @param name - The name of the file in the folder.
 * @param options - The wait for a lock. A database that stays locked has the fault `busy`, and it can be a good file.
 */
export function databaseFacts(folder: string, name: string, options: Pick<CheckDatabasesOptions, "busyTimeoutMs"> = {}): DatabaseFacts {
  const path = join(folder, name);
  const bytes = statSync(path).size;
  try {
    const db = openDatabase(path, { readOnly: true, busyTimeoutMs: options.busyTimeoutMs ?? COPY_BUSY_TIMEOUT_MS });
    try {
      return readTransaction(db, () => {
        const integrity = checkIntegrity(db);
        if (!integrity.ok) throw new IntegrityError(integrity.problems);
        // SQLite reads the lost end of a cut last page as zeros, and its integrity check does not tell it
        const pageBytes = Number(db.prepare("PRAGMA page_size").get()?.["page_size"]);
        if (bytes % pageBytes !== 0) throw new IntegrityError([`The file has ${bytes} bytes. That is not a full number of pages of ${pageBytes} bytes, so the last page is cut.`]);
        // The names of the own tables of SQLite start with sqlite_. In LIKE, a _ with no escape is each character.
        const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name").all();
        // Object.fromEntries keeps a table with the name __proto__. An assignment to such a key does not.
        const rows = Object.fromEntries(
          tables.map((row) => {
            const table = String(row["name"]);
            return [table, Number(db.prepare(`SELECT count(*) AS n FROM "${table.replaceAll('"', '""')}"`).get()?.["n"])];
          }),
        );
        return { name, bytes, problem: null, fault: null, rows };
      });
    } finally {
      db.close();
    }
  } catch (error) {
    return { name, bytes, problem: errorMessage(error), fault: sqliteFault(error)?.kind ?? null, rows: {} };
  }
}

/**
 * This function gives the facts of each database at the top of a folder. Use it on the computer that gets a copy.
 * Compare the facts with the facts of `copyDatabases`. A file that goes away during the check has no record. A file that
 * this process cannot read has a record with a problem.
 *
 * @param folder - The path of the folder.
 * @param options - The wait for a lock and the telemetry of the check.
 */
export function checkDatabases(folder: string, options: CheckDatabasesOptions = {}): DatabaseFacts[] {
  const telemetry = options.telemetry ?? NO_TELEMETRY;
  return telemetry.folder("check", () => databaseNames(folder).flatMap((name) => {
    try {
      return [telemetry.database("check", () => databaseFacts(folder, name, options))];
    } catch (error) {
      if (systemCode(error) === "ENOENT") return [];
      throw error;
    }
  }));
}

/**
 * This function copies each SQLite database at the top of a folder to a different folder with `snapshot`, and gives the
 * facts of each copy. Each copy is one consistent state, also while a program writes to the database. It has the rows of
 * the WAL file, and it has no WAL file. The states of two databases can be from different times.
 *
 * - The function makes the target folder with owner-only rights. A folder that is there keeps its rights.
 * - Each copy has owner-only rights from its first byte. Windows does not use these rights.
 * - The function replaces no file. It throws before the first copy when the target has a file with the name of a database.
 *   An old `-wal`, `-shm` or `-journal` file of such a name also stops it.
 * - A copy that fails stops the function. The error names the database, and its cause is the error of SQLite. The copies
 *   from before stay in the target.
 * - A file that this process cannot read has a record with a problem, and the other databases get their copies.
 *
 * The function is synchronous. It holds the event loop for the time of all copies, so start it in a program of its own.
 *
 * @param from - The path of the folder with the databases.
 * @param to - The path of the target folder.
 * @param options - The wait for a lock and the telemetry of the copy.
 * @returns The facts of each copy. The list is empty for a folder with no database.
 */
export function copyDatabases(from: string, to: string, options: CopyDatabasesOptions = {}): DatabaseFacts[] {
  const telemetry = options.telemetry ?? NO_TELEMETRY;
  const busyTimeoutMs = options.busyTimeoutMs ?? COPY_BUSY_TIMEOUT_MS;
  return telemetry.folder("copy", () => {
    const names = databaseNames(from);
    mkdirSync(to, { recursive: true, mode: 0o700 });
    for (const name of names) {
      const there = nameInUse(to, name);
      if (there !== undefined) throw inUse(there, to);
    }
    return names.map((name) =>
      telemetry.database("copy", () => {
        // Nobody knows if this file is a database, so it does not stop the copies of the databases. When SQLite can open it,
        // it is a database, and it gets its copy.
        if (fileKind(join(from, name)) === "no-read") {
          const facts = databaseFacts(from, name, { busyTimeoutMs });
          if (facts.problem !== null) return facts;
        }
        try {
          const db = openDatabase(join(from, name), { readOnly: true, busyTimeoutMs });
          try {
            snapshot(db, join(to, name), { mode: 0o600 });
          } finally {
            db.close();
          }
        } catch (error) {
          throw new Error(`The copy of ${name} failed: ${errorMessage(error)}`, { cause: error });
        }
        return databaseFacts(to, name);
      }),
    );
  });
}
