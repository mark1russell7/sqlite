/**
 * The facts of the databases of a folder, and the shape of the telemetry of the work on them. This module loads no event
 * log and no recovery. Thus a change of those two does not start the cost gate of the entry `/otel`.
 *
 * @packageDocumentation
 */
import type { SqliteFaultKind } from "./faults.ts";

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

/** The record of one file in the result of `copyFolder`. */
export interface FileCopy extends DatabaseFacts {
  /** This value is `database` for a SQLite database, and `file` for each other file. A `file` has no `rows`. */
  readonly kind: "database" | "file";
  /** This value is the code of an error of the file system, for example `EACCES`, or `null`. */
  readonly code: string | null;
}

/** The result of `copyFolder`. */
export interface FolderCopy {
  /** This value is true when each file has a good copy in the target. */
  readonly ok: boolean;
  /** This list has one record for each file, in alphabetical sequence. A record with a problem has no file in the target. */
  readonly files: readonly FileCopy[];
  /** These names are the entries that are not files, for example a folder or a link. The copy does not take them. */
  readonly skipped: readonly string[];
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
  /** This function does the work on one file that is not a database, and gives its result. With no such function, the work has no telemetry of its own. */
  file?(operation: FolderOperation, work: () => FileCopy): FileCopy;
}
