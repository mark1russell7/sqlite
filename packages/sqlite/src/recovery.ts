/**
 * The recovery of a broken file. This module has the integrity check and the quarantine of a file with its WAL and SHM
 * files. It also has the salvage of the readable events of a log and a snapshot of an open database.
 *
 * @packageDocumentation
 */
import { errorMessage } from "@mark1russell7/text";
import { closeSync, existsSync, fchmodSync, fstatSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  checkTable,
  pruneRecordOf,
  redactionOf,
  RESTORE,
  type EventLog,
  type FullRow,
  type LogRecord,
  type LowWater,
  type PruneRecord,
  type PruneRow,
  type Redaction,
  type RestorableLog,
} from "./event-log.ts";
import { sqliteFault, type SqliteFault } from "./faults.ts";
import { observed, type FileOutcome, type FileTelemetry } from "./file-facts.ts";
import { NodeDatabase } from "./node-sqlite.ts";
import { isBrokenFile, readBrokenLog, rowsOf } from "./salvage-read.ts";
import { parseFunction, type Parse } from "./schema.ts";

/** The result of an integrity check. `problems` has the text of each problem that SQLite found. */
export interface Integrity {
  /** This value is `true` when the check found no problem. */
  readonly ok: boolean;
  /** This list has the text of each problem that the check found, up to the limit of the check. A file that is not a database gives one problem. The list is empty when `ok` is `true`. */
  readonly problems: readonly string[];
}

/** The options of `checkIntegrity`. */
export interface IntegrityOptions {
  /** This value selects `PRAGMA quick_check`. It is faster, but it does not compare the indexes with their tables. The default is `false`. */
  readonly quick?: boolean | undefined;
  /** This value is the highest count of problems that the check gives. The default is 100. */
  readonly limit?: number | undefined;
  /** This value gives telemetry to the check. The default is no telemetry. */
  readonly telemetry?: FileTelemetry | undefined;
}

/**
 * The error of a file that failed its integrity check. Its result code is `SQLITE_CORRUPT`, so `sqliteFault` gives the
 * kind `corrupt` and the action `quarantine`.
 */
export class IntegrityError extends Error {
  override readonly name = "IntegrityError";
  readonly code = "ERR_SQLITE_ERROR";
  readonly errcode = 11;
  readonly errstr = "database disk image is malformed";
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`The file failed its integrity check: ${problems.slice(0, 3).join(" | ")}${problems.length > 3 ? ` (and ${String(problems.length - 3)} more)` : ""}`);
    this.problems = problems;
  }
}

/**
 * This function does the integrity check of SQLite on a connection. A file that is not a database gives a problem, not
 * an error. A different error, for example a lock that is not free, goes to the caller.
 *
 * @param db - The connection.
 * @param options - The kind of check and the highest count of problems.
 */
export function checkIntegrity(db: DatabaseSync, options: IntegrityOptions = {}): Integrity {
  const sql = integritySql(options);
  const check = (): Integrity => {
    try {
      const rows = db.prepare(sql).all() as Record<string, unknown>[];
      return integrityOfLines(rows.map((row) => String(Object.values(row)[0])));
    } catch (error) {
      return integrityOfError(error);
    }
  };
  return observed(options.telemetry, "check", check, checkOutcome);
}

/** This function gives the outcome of a check for its telemetry. The text of a problem can hold a name, so only the count goes out. */
export function checkOutcome(integrity: Integrity): FileOutcome {
  return { kind: integrity.ok ? "passed" : "broken", facts: { "sqlite.file.problems": integrity.problems.length }, problem: integrity.ok ? undefined : "corrupt" };
}

/**
 * This function gives the SQL of an integrity check. It throws a `RangeError` for a limit that is not a whole number
 * of 1 or more.
 *
 * @param options - The kind of check and the highest count of problems.
 */
export function integritySql(options: IntegrityOptions): string {
  const limit = options.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError(`The limit of problems must be a whole number of 1 or more, not ${String(limit)}.`);
  const pragma = options.quick === true ? "quick_check" : "integrity_check";
  return `PRAGMA ${pragma}(${String(limit)})`;
}

/** This function gives the result of a check from the lines of its pragma. The line `ok` is not a problem. */
export function integrityOfLines(lines: readonly string[]): Integrity {
  const problems = lines.filter((text) => text !== "ok");
  return { ok: problems.length === 0, problems };
}

/** This function gives the result of a check that threw. A fault of a broken file is a problem. It throws each other error. */
export function integrityOfError(error: unknown): Integrity {
  if (!isBrokenFile(error)) throw error;
  return { ok: false, problems: [errorMessage(error)] };
}

/** The options of `quarantine`. */
export interface QuarantineOptions {
  /** This value is the folder of the quarantine folders. It must be on the volume of the file. The default is the folder of the file. */
  readonly folder?: string | undefined;
  /** This value is the time in the name of the quarantine folder. The default is the time of the call. */
  readonly now?: Date | undefined;
  /** This value gives telemetry to the move of the files. The default is no telemetry. */
  readonly telemetry?: FileTelemetry | undefined;
}

/** The result of a quarantine. */
export interface Quarantined {
  /** This value is the new folder that has the files. */
  readonly folder: string;
  /** This value is the new path of the database file, or `undefined` when only its WAL, SHM or journal file was there. */
  readonly database: string | undefined;
  /** This value is the new path of each file that moved. */
  readonly files: readonly string[];
}

/** The files of a database, in the order of the move: the main file goes last. */
export const COMPANIONS = ["-wal", "-shm", "-journal", ""] as const;

/**
 * This function moves a database file and its WAL, SHM and journal files into a new folder `<name>.broken-<time>`. Then a
 * new open of the path makes an empty file, and the broken files stay for a salvage.
 *
 * Close each connection to the file first. The WAL file moves before the main file: a WAL file without its main file
 * must not go into a new file. The function throws when the path has none of the files.
 *
 * When a move fails, the function moves the files back and throws the error. Thus the main file keeps its WAL file. When a
 * file does not go back, the error names the folder that has it.
 *
 * @param path - The path of the database file.
 * @param options - The folder of the quarantine and the time in its name.
 */
export function quarantine(path: string, options: QuarantineOptions = {}): Quarantined {
  return observed(options.telemetry, "quarantine", () => moveAway(path, options), ({ files }) => ({ kind: "moved", facts: { "sqlite.file.files": files.length } }));
}

/** This function does the work of `quarantine`. */
function moveAway(path: string, options: QuarantineOptions): Quarantined {
  const present = COMPANIONS.filter((suffix) => existsSync(path + suffix));
  if (present.length === 0) throw new Error(`There is no database file at ${path}.`);
  const folder = quarantineFolder(path, options, (candidate) => {
    try {
      mkdirSync(candidate);
      return true;
    } catch (error) {
      if ((error as { code?: unknown }).code !== "EEXIST") throw error;
      return false;
    }
  });
  const files: string[] = [];
  const moved: { readonly from: string; readonly to: string }[] = [];
  try {
    for (const suffix of present) {
      const target = join(folder, basename(path) + suffix);
      renameSync(path + suffix, target);
      files.push(target);
      moved.push({ from: path + suffix, to: target });
    }
  } catch (error) {
    const stay = moved.reverse().filter(({ from, to }) => !movedBack(from, to));
    if (stay.length > 0) throw new Error(`The quarantine of ${path} stopped, and ${stay.map(({ to }) => basename(to)).join(", ")} is now in ${folder}. Move it back before an open of the path: ${errorMessage(error)}`, { cause: error });
    rmdirSync(folder);
    throw error;
  }
  return { folder, database: present.includes("") ? join(folder, basename(path)) : undefined, files };
}

/** This function moves a file back to its path, and tells if it did. It replaces no file. */
function movedBack(from: string, to: string): boolean {
  if (existsSync(from)) return false;
  try {
    renameSync(to, from);
    return true;
  } catch {
    return false;
  }
}

/**
 * This function gives the folder `<name>.broken-<time>` of a quarantine, or `<name>.broken-<time>-<n>` when the name is
 * in use. `take` tells if a name is free, and it can make the folder.
 */
export function quarantineFolder(path: string, options: QuarantineOptions, take: (folder: string) => boolean): string {
  const stamp = (options.now ?? new Date()).toISOString().replace(/\.\d+Z$/, "Z").replace(/[-:]/g, "");
  const parent = options.folder ?? dirname(path);
  const name = `${basename(path)}.broken-${stamp}`;
  for (let n = 1; ; n++) {
    const folder = join(parent, n === 1 ? name : `${name}-${String(n)}`);
    if (take(folder)) return folder;
  }
}

/** The result of `openOrQuarantine`. `quarantined` and `fault` are there only when the first open found a broken file. */
export interface Recovered<T> {
  readonly value: T;
  readonly quarantined: Quarantined | undefined;
  readonly fault: SqliteFault | undefined;
}

/**
 * This function opens a file with `open`. A broken file makes the open fail. Then the function moves the file into
 * quarantine and opens the path again, so the app starts with an empty file.
 *
 * `open` must close its connection when it throws. An `IntegrityError` from `open` also starts the quarantine. Each
 * other error goes to the caller, and the second open does not catch its errors.
 *
 * @param path - The path of the database file.
 * @param open - The function that opens the file, for example `openEventLog` with its arguments.
 * @param options - The options of the quarantine.
 */
export function openOrQuarantine<T>(path: string, open: (path: string) => T, options: QuarantineOptions = {}): Recovered<T> {
  try {
    return { value: open(path), quarantined: undefined, fault: undefined };
  } catch (error) {
    const fault = sqliteFault(error);
    if (fault?.action !== "quarantine") throw error;
    const quarantined = quarantine(path, options);
    return { value: open(path), quarantined, fault };
  }
}

/** The options of `salvageEventLog`. */
export interface SalvageOptions<E> {
  /**
   * This value changes a stored JSON value into an event. It is a function that throws on a value that is not an event,
   * or a validator of the Standard Schema. A schema of zod 4 is such a validator. The salvage uses it on each readable event.
   */
  readonly parse: Parse<E>;
  /** This value is the table of the log in the broken file. The default is `events`. */
  readonly table?: string | undefined;
  /** This value gives telemetry to the salvage. The default is no telemetry. */
  readonly telemetry?: FileTelemetry | undefined;
}

/** The result of a salvage. */
export interface Salvaged {
  /** This value is the count of events that the salvage read and parsed. */
  readonly read: number;
  /** These values are the counts of the results of the append of the read events to the new log. */
  readonly added: number;
  readonly duplicate: number;
  readonly conflict: number;
  /**
   * This value is the count of read events that the new log refused, because a prune or a redaction of the new log covers
   * them. It is 0 for a new log that is empty.
   */
  readonly refused: number;
  /** This value is the count of positions of the broken log that the salvage could not read or parse. */
  readonly lost: number;
  /**
   * This value is `true` when the count `lost` is not certain, and else it is not there. The file does not open, no index
   * of the log is readable, or the index and the table have different positions.
   */
  readonly lostUncertain?: boolean | undefined;
  /** This value is the count of redacted events. The new log gets the stub of each one, thus an append of its id gives `redacted`. */
  readonly redacted: number;
  /** This value is the count of prune records that the new log got from the broken log. */
  readonly prunes: number;
  /** This value is the count of low-water times that the salvage read from the broken log. */
  readonly lowWaters: number;
  /** This value has the text of each problem, for the report of the recovery. */
  readonly problems: readonly string[];
}

/** The count of events in one transaction of the salvage. */
const BATCH = 500;

const NOT_TEXTS = "the id, the time and the type must be texts";

/** This function tells if each value is a text. */
const areTexts = (...values: readonly unknown[]): boolean => values.every((value) => typeof value === "string");

/**
 * This function reads the readable events of a log in a broken file, and appends them to a different log. The broken
 * file does not change: the function opens it read-only.
 *
 * The function reads the table of the log in order. When the read stops at a broken page, it seeks the next position that
 * SQLite can read, and continues there. Thus a hole of a prune costs no time.
 *
 * SQLite does not report each fault in a read. Thus the function compares the positions of the read events with an index
 * of the log. Each position that only the index has is a lost event.
 *
 * The salvage also keeps what the broken log removed. The new log gets the stub of each redacted event, the prune records
 * and the low-water times. Thus a late copy of a removed event gives `pruned`, and a late copy of a redacted event gives
 * `redacted`. The new log counts its positions from its own head. A prune record keeps the positions of the broken log.
 *
 * @param source - The path of the broken file, for example `database` of the result of `quarantine`.
 * @param target - The new log.
 * @param options - The parse of the events and the table of the log.
 */
export function salvageEventLog<E extends LogRecord>(source: string, target: EventLog<E>, options: SalvageOptions<E>): Salvaged {
  return observed(options.telemetry, "salvage", () => salvageInto(source, target, options), (salvaged) => salvageOutcome(salvaged.added + salvaged.duplicate, salvaged.lost + salvaged.conflict, salvaged.lostUncertain === true));
}

/** This function gives the outcome of a salvage for its telemetry, from the counts of the kept and the lost events. */
export function salvageOutcome(kept: number, lost: number, uncertain: boolean): FileOutcome {
  const complete = lost === 0 && !uncertain;
  return { kind: complete ? "complete" : "lost", facts: { "sqlite.salvage.kept": kept, "sqlite.salvage.lost": lost, "sqlite.salvage.lost_uncertain": uncertain }, problem: complete ? undefined : "lost-events" };
}

/** This function does the work of `salvageEventLog`. */
function salvageInto<E extends LogRecord>(source: string, target: EventLog<E>, options: SalvageOptions<E>): Salvaged {
  const table = options.table ?? "events";
  checkTable(table);
  const counts = { read: 0, added: 0, duplicate: 0, conflict: 0, refused: 0, lost: 0, redacted: 0, prunes: 0, lowWaters: 0 };
  const problems: string[] = [];
  let lostUncertain = false;
  // A log that is not from this package can have no restore
  const restore = (target as EventLog<E> & Partial<RestorableLog>)[RESTORE];
  let pending: E[] = [];
  let stubs: Redaction[] = [];
  const parse = parseFunction(options.parse);
  // At most one of the two lists has entries, so the new log gets the events and the stubs in the order of the broken log
  const flush = (): void => {
    if (stubs.length > 0) restore?.redacted(stubs);
    stubs = [];
    if (pending.length === 0) return;
    for (const result of target.appendAll(pending)) {
      if (result.kind === "added") counts.added++;
      else if (result.kind === "duplicate") counts.duplicate++;
      else if (result.kind === "conflict") counts.conflict++;
      else counts.refused++;
    }
    pending = [];
  };
  const take = (row: FullRow): void => {
    const { seq, body, redacted } = row;
    if (redacted !== null) {
      // A broken row can have a value of a wrong type, and the new log refuses such a stub with an error
      if (!areTexts(row.id, row.at, row.type, redacted)) {
        counts.lost++;
        problems.push(`The redacted event at the position ${String(seq)} is not valid: ${NOT_TEXTS}`);
        return;
      }
      counts.redacted++;
      if (pending.length > 0) flush();
      stubs.push(redactionOf(row, redacted));
      if (stubs.length >= BATCH) flush();
      return;
    }
    if (stubs.length > 0) flush();
    try {
      const event: E = parse(JSON.parse(body));
      // A parser that checks nothing can give a value that the new log refuses with an error
      if (!areTexts(event.id, event.at, event.type)) throw new TypeError(NOT_TEXTS);
      pending.push(event);
      counts.read++;
    } catch (error) {
      counts.lost++;
      problems.push(`The event at the position ${String(seq)} is not valid: ${errorMessage(error)}`);
    }
    if (pending.length >= BATCH) flush();
  };
  let db: DatabaseSync | undefined;
  try {
    db = new NodeDatabase(source, { readOnly: true });
    db.prepare("SELECT name FROM sqlite_master LIMIT 1").get();
  } catch (error) {
    db?.close();
    // The statement is correct SQL. Thus an SQL error also comes from the file, for example "unsupported file format".
    if (!isBrokenFile(error) && sqliteFault(error)?.kind !== "sql") throw error;
    return { ...counts, lostUncertain: true, problems: [`The file is not readable: ${errorMessage(error)}`] };
  }
  try {
    // A log of 0.9 or older has no column of redactions
    const redacted = hasColumn(db, table, "redacted") ? "redacted" : "NULL AS redacted";
    const { lost, uncertain } = readBrokenLog(db, table, redacted, take, problems);
    counts.lost += lost;
    lostUncertain = uncertain;
    flush();
    // The low-water times come after the events: they refuse an event that a prune kept, for example the event at the head
    const lowWaters = readLowWaters(db, table, problems);
    const prunes = readPrunes(db, table, problems);
    counts.lowWaters = lowWaters.length;
    if (lowWaters.length + prunes.length + counts.redacted > 0) {
      if (restore === undefined) problems.push("The new log has no restore, so it did not get the low-water times, the prune records or the redacted events.");
      else counts.prunes = restore.erasures({ lowWaters, prunes, redacted: counts.redacted });
    }
  } finally {
    db.close();
  }
  return { ...counts, ...(lostUncertain ? { lostUncertain } : {}), problems };
}

/**
 * This function reads the rows of a table of a broken log in the order of the table. A log of 0.9 or older does not have
 * the table, and then it gives no row. After a broken page, it gives the rows before the page and a problem.
 */
function readRows<T, R>(db: DatabaseSync, table: string, columns: string, what: string, problems: string[], rowOf: (row: T) => R): R[] {
  const rows: R[] = [];
  let last = 0;
  try {
    for (const row of rowsOf<T>(db.prepare(`SELECT ${columns} FROM "${table}" NOT INDEXED`))) {
      last++;
      try {
        rows.push(rowOf(row));
      } catch (error) {
        problems.push(`The row ${String(last)} of ${what} is not valid: ${errorMessage(error)}`);
      }
    }
    return rows;
  } catch (error) {
    if (sqliteFault(error)?.kind === "sql") return rows;
    if (!isBrokenFile(error)) throw error;
    problems.push(`The read of ${what} stopped after the row ${String(last)}, so the new log can add a removed event again: ${errorMessage(error)}`);
    return rows;
  }
}

/** This function reads the low-water times of a broken log. */
function readLowWaters(db: DatabaseSync, table: string, problems: string[]): LowWater[] {
  return readRows(db, `${table}_low_water`, "every, type, at", "the low-water times", problems, (row: { every: number; type: string; at: string }) => {
    if (!areTexts(row.type, row.at)) throw new TypeError("the type and the time must be texts");
    return { type: row.every === 1 ? undefined : row.type, at: row.at };
  });
}

/** This function reads the prune records of a broken log. */
function readPrunes(db: DatabaseSync, table: string, problems: string[]): PruneRecord[] {
  return readRows(db, `${table}_prunes`, "n, at, types, through, count, first, last, head, complete", "the prune records", problems, (row: PruneRow) => {
    const numbers = [row.n, row.count, row.head, row.complete, row.first ?? 0, row.last ?? 0];
    if (!areTexts(row.at, row.through) || !numbers.every((value) => typeof value === "number")) throw new TypeError("a column has a value of a wrong type");
    return pruneRecordOf(row);
  });
}

/** This function tells if a table of a broken file has a column. A table that SQLite cannot read gives false. */
function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  try {
    db.prepare(`SELECT ${column} FROM "${table}" LIMIT 0`);
    return true;
  } catch (error) {
    if (!isBrokenFile(error) && sqliteFault(error)?.kind !== "sql") throw error;
    return false;
  }
}

/** The options of `snapshot`. */
export interface SnapshotOptions {
  /**
   * This value is the mode of the file of the copy, for example `0o600` for owner-only rights. The file has the mode before
   * the first byte of the copy. A read-only mode, for example `0o400`, has the write right of the owner until the copy is
   * complete. The default is the mode that SQLite gives. Windows does not use the mode.
   */
  readonly mode?: number | undefined;
  /** This value gives telemetry to the snapshot. The default is no telemetry. */
  readonly telemetry?: FileTelemetry | undefined;
}

/** The result of `snapshot`. */
export interface Snapshot {
  /** This value is the path of the copy. */
  readonly path: string;
  /** This value is the size of the copy in bytes. */
  readonly bytes: number;
}

/**
 * This function writes a copy of an open database to a file with `VACUUM INTO`. The copy is one consistent state, and
 * writers can continue during the copy. The function writes a temporary file first, and then it replaces the file at the
 * path. Thus a reader of the path sees the old copy or the new copy.
 *
 * The function throws when the path has an old WAL file or journal with content. SQLite plays such a file into the new
 * copy, and then the copy has the old data. Close each connection to the path first, or move its files away.
 *
 * Do not use the function in a transaction. The copy has no WAL file, and its pages are compact.
 *
 * @param db - The connection of the database.
 * @param path - The path of the copy. A file at the path gets the new copy.
 * @param options - The mode of the file of the copy.
 */
export function snapshot(db: DatabaseSync, path: string, options: SnapshotOptions = {}): Snapshot {
  return observed(options.telemetry, "snapshot", () => writeSnapshot(db, path, options.mode), ({ bytes }) => ({ kind: "written", facts: { "sqlite.file.bytes": bytes } }));
}

/** The rights that the owner needs while SQLite writes a copy. */
const OWNER_WRITES = 0o600;

/** This function does the work of `snapshot`. */
function writeSnapshot(db: DatabaseSync, path: string, mode: number | undefined): Snapshot {
  const temporary = `${path}.${randomUUID().slice(0, 8)}.tmp`;
  refuseOldJournal(path);
  try {
    // VACUUM INTO writes into an empty file and keeps its mode
    if (mode !== undefined) writeFileSync(temporary, "", { flag: "wx", mode: mode | OWNER_WRITES });
    db.prepare("VACUUM INTO ?").run(temporary);
    syncFile(temporary, mode);
    // A different program can open the path during the copy
    refuseOldJournal(path);
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  syncFolder(dirname(path));
  return { path, bytes: statSync(path).size };
}

/** This function throws when a path has a WAL file or a journal with content. */
function refuseOldJournal(path: string): void {
  for (const old of [`${path}-wal`, `${path}-journal`]) {
    if ((statSync(old, { throwIfNoEntry: false })?.size ?? 0) === 0) continue;
    throw new Error(`The file ${old} is there, and SQLite plays it into the new copy. Close each connection to ${path} or move its files away, and then write the copy again.`);
  }
}

/** This function writes the data of a file to the disk. First it takes away the rights that `mode` does not have. */
export function syncFile(path: string, mode?: number): void {
  const fd = openSync(path, "r+");
  try {
    if (mode !== undefined && (mode & OWNER_WRITES) !== OWNER_WRITES) fchmodSync(fd, fstatSync(fd).mode & mode);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** This function writes the entries of a folder to the disk, so a rename in the folder stays after a power cut. */
export function syncFolder(path: string): void {
  // Windows has no sync of a folder
  if (process.platform === "win32") return;
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
