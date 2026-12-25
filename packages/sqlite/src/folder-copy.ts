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
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { openDatabase } from "./database.ts";
import { sqliteFault, type SqliteFaultKind } from "./faults.ts";
import { checkIntegrity, IntegrityError, messageOf, snapshot } from "./recovery.ts";

/** The first bytes of each SQLite database that has a page. */
const MAGIC = Buffer.from("SQLite format 3\0", "latin1");

/** The time in milliseconds that a copy waits for the lock of a different connection, when the options give none. */
const COPY_BUSY_TIMEOUT_MS = 10_000;

/** The facts of one database file of a folder. */
export interface DatabaseFacts {
  /** This value is the name of the file, with no folder. */
  readonly name: string;
  /** This value is the size of the file in bytes, with no WAL file. */
  readonly bytes: number;
  /** This text is the problem of the file, or `null` for a file that passed its check. */
  readonly problem: string | null;
  /** This value is the kind of the fault of SQLite, for example `corrupt`. It is `null` for a good file and for a problem that is not a fault of SQLite. */
  readonly fault: SqliteFaultKind | null;
  /** This value has the count of rows of each table, by the name of the table. It is empty for a file with a problem. */
  readonly rows: Readonly<Record<string, number>>;
}

/** The work on the databases of a folder: a copy with its check, or a check only. */
export type FolderOperation = "copy" | "check";

/**
 * The telemetry of the work on a folder. This module has no import of OpenTelemetry. The function `folderTelemetry` of
 * the entry `@mark1russell7/sqlite/otel` gives one with spans, a duration metric and a log record.
 */
export interface FolderTelemetry {
  /** This function does the work on one folder, and gives its result. It throws the error of the work. */
  folder(operation: FolderOperation, work: () => DatabaseFacts[]): DatabaseFacts[];
  /** This function does the work on one database in the work on its folder, and gives its result. It throws the error of the work. */
  database(operation: FolderOperation, work: () => DatabaseFacts): DatabaseFacts;
}

/** The options of `checkDatabases`. */
export interface CheckDatabasesOptions {
  /** This value gives telemetry to the check of the folder and of each database. The default is no telemetry. */
  readonly telemetry?: FolderTelemetry | undefined;
}

/** The options of `copyDatabases`. */
export interface CopyDatabasesOptions extends CheckDatabasesOptions {
  /** This value is the time in milliseconds that the copy of one database waits for a lock. The default is 10000. */
  readonly busyTimeoutMs?: number | undefined;
}

/** The telemetry of a call with no telemetry: it does the work. */
const NO_TELEMETRY: FolderTelemetry = { folder: (_operation, work) => work(), database: (_operation, work) => work() };

/** This function tells if a file starts with the first bytes of a SQLite database. */
function isDatabase(path: string): boolean {
  const file = openSync(path, "r");
  try {
    const head = Buffer.alloc(MAGIC.length);
    return readSync(file, head, 0, head.length, 0) === head.length && head.equals(MAGIC);
  } finally {
    closeSync(file);
  }
}

/**
 * This function gives the names of the SQLite databases at the top of a folder, in alphabetical sequence. It reads the
 * first bytes of each file, so the name of a file does not matter. It follows no link, and it gives no empty file.
 *
 * @param folder - The path of the folder.
 */
export function databaseNames(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isFile() && isDatabase(join(folder, entry.name)))
    .map((entry) => entry.name)
    .sort();
}

/**
 * This function reads the facts of one database of a folder, on a read-only connection. A database that does not open or
 * does not pass its integrity check gives a problem, not an error. A file that is not there gives an error.
 *
 * The function also finds a file whose last page is not complete. The integrity check of SQLite does not find it.
 *
 * The rows of a virtual table are in its own tables, for example the tables of a text index. The facts have these tables,
 * and they do not have the virtual table.
 *
 * @param folder - The path of the folder.
 * @param name - The name of the file in the folder.
 */
export function databaseFacts(folder: string, name: string): DatabaseFacts {
  const path = join(folder, name);
  const bytes = statSync(path).size;
  try {
    const db = openDatabase(path, { readOnly: true });
    try {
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
    } finally {
      db.close();
    }
  } catch (error) {
    return { name, bytes, problem: messageOf(error), fault: sqliteFault(error)?.kind ?? null, rows: {} };
  }
}

/**
 * This function gives the facts of each database at the top of a folder. Use it on the computer that gets a copy.
 * Compare the facts with the facts of `copyDatabases`.
 *
 * @param folder - The path of the folder.
 * @param options - The telemetry of the check.
 */
export function checkDatabases(folder: string, options: CheckDatabasesOptions = {}): DatabaseFacts[] {
  const telemetry = options.telemetry ?? NO_TELEMETRY;
  return telemetry.folder("check", () => databaseNames(folder).map((name) => telemetry.database("check", () => databaseFacts(folder, name))));
}

/**
 * This function copies each SQLite database at the top of a folder to a different folder with `snapshot`, and gives the
 * facts of each copy. Each copy is one consistent state, also while a program writes to the database. It has the rows of
 * the WAL file, and it has no WAL file. The states of two databases can be from different times.
 *
 * - The function makes the target folder with owner-only rights. A folder that is there keeps its rights.
 * - Each copy has owner-only rights from its first byte. Windows does not use these rights.
 * - The function replaces no file. It throws before the first copy when the target has a file with the name of a database.
 * - A copy that fails stops the function. The error names the database, and its cause is the error of SQLite. The copies
 *   from before stay in the target.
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
    const there = names.find((name) => existsSync(join(to, name)));
    if (there !== undefined) throw new Error(`The file ${there} is already in ${to}. Give an empty folder, because the copy replaces no file.`);
    return names.map((name) =>
      telemetry.database("copy", () => {
        try {
          const db = openDatabase(join(from, name), { readOnly: true, busyTimeoutMs });
          try {
            snapshot(db, join(to, name), { mode: 0o600 });
          } finally {
            db.close();
          }
        } catch (error) {
          throw new Error(`The copy of ${name} failed: ${messageOf(error)}`, { cause: error });
        }
        return databaseFacts(to, name);
      }),
    );
  });
}
