/**
 * A typed append-only log of events in SQLite. The log is a grow-only set of events with an order: an event that the log
 * has already changes nothing. The caller keeps a state, and the log keeps the file equal to it.
 *
 * A prune removes old events by type and time, and a redaction replaces the body of one event with a stub. Neither lowers
 * the head, and the log gives no position two times.
 *
 * @packageDocumentation
 */
import type { SqlConnection, SqlStatement } from "./connection.ts";
import { migrate, SCHEMA_VERSIONS_TABLE } from "./migrate.ts";
import { isInTransaction } from "./probe.ts";
import { parseFunction, type Parse } from "./schema.ts";
import { inOperationSpan } from "./trace.ts";
import { isPlainName } from "./sql-name.ts";
import { transaction, type Nested } from "./transaction.ts";

/** The fields that the log reads from each event. The log keeps the full event as JSON. */
export interface LogRecord {
  readonly id: string;
  readonly at: string;
  readonly type: string;
}

/**
 * This function accepts an event into the state of the caller, or refuses it. It gives a problem when it refuses the
 * event, and then it must not change the state.
 */
export type Accept<E, P> = (event: E) => P | undefined;

/** This function tells if a new event is equal to the stored event with the same id. */
export type Equal<E> = (stored: E, event: E) => boolean;

/**
 * The result of the append of one event.
 *
 * - `added`: the log did not have the id, `accept` accepted the event, and the log wrote it at the position `seq`.
 * - `duplicate`: the log has an equal event at the position `seq`. Nothing changed, and `accept` did not get the event.
 * - `conflict`: the log has a different event with the same id at the position `seq`. Nothing changed.
 * - `refused`: `accept` refused the event with the problem `problem`. Nothing changed.
 * - `pruned`: the time of the event is at or before `lowWater`, the low-water time of its type. A prune can have removed
 *   the event, thus the log does not add it again. Nothing changed, and `accept` did not get the event.
 * - `redacted`: the log has a redacted event with the same id at the position `seq`. Nothing changed.
 */
export type Appended<E, P> =
  | { readonly kind: "added"; readonly seq: number }
  | { readonly kind: "duplicate"; readonly seq: number }
  | { readonly kind: "conflict"; readonly seq: number; readonly stored: E }
  | { readonly kind: "refused"; readonly problem: P }
  | { readonly kind: "pruned"; readonly lowWater: string }
  | { readonly kind: "redacted"; readonly seq: number };

/** One event of a log and its position. The first position is 1, and each new event gets a higher position. */
export interface LogEntry<E> {
  readonly seq: number;
  readonly event: E;
}

/** The options of a read of a log. */
export interface ReadOptions {
  /** This value is a position. The read gives only the events after it. The default is 0, so the read starts at the first event. */
  readonly after?: number | undefined;
  /** This value is a list of types. The read gives only the events of these types. The default is each type. */
  readonly types?: readonly string[] | undefined;
  /** This value is the highest count of events that the read gives. The default is no limit. */
  readonly limit?: number | undefined;
}

/** The options of a prune of a log. */
export interface PruneOptions {
  /**
   * This time is the end of the prune: the prune removes the events with a time at or before it. The log compares the
   * texts of the times, thus give each time in one format, for example ISO 8601 in UTC with the same digits.
   */
  readonly through: string;
  /** This value is a list of types. The prune removes only the events of these types. The default is each type. */
  readonly types?: readonly string[] | undefined;
  /**
   * This value is the highest count of events that the prune removes. Thus a prune in small steps holds the write lock
   * for a short time. The default is no limit.
   */
  readonly limit?: number | undefined;
  /** This time is the time of the prune in its record. The default is the time of the clock in ISO 8601. */
  readonly at?: string | undefined;
}

/** The record of one prune. The log keeps a record of each prune, also of the first prune that removed no event. */
export interface PruneRecord {
  /** This number is the order of the record. The first record has the number 1. */
  readonly n: number;
  /** This time is the time of the prune. */
  readonly at: string;
  /** This value is the list of types of the prune, or `undefined` for each type. */
  readonly types: readonly string[] | undefined;
  /** This time is the end of the prune. */
  readonly through: string;
  /** This value is the count of events that the prune removed. */
  readonly count: number;
  /** This value is the first position that the prune removed, or `undefined` when it removed no event. */
  readonly first: number | undefined;
  /** This value is the last position that the prune removed, or `undefined` when it removed no event. */
  readonly last: number | undefined;
  /** This value is the head at the prune. The prune does not remove the event at the head. */
  readonly head: number;
  /**
   * This value is true when the log has no event of the prune in the range after the prune. It is false when the limit
   * stopped the prune, or when the event at the head is in the range.
   */
  readonly complete: boolean;
}

/** The result of a prune: its record, and the reason of a prune that is not complete. */
export interface Pruned extends PruneRecord {
  /**
   * This value tells why the prune is not complete. With `limit`, the range has more events that a next prune can remove.
   * With `head`, only the event at the head is in the range, and no prune removes it. A complete prune has no value.
   */
  readonly stop?: "limit" | "head" | undefined;
}

/** The options of a redaction. */
export interface RedactOptions {
  /** This text is the reason of the redaction. The stub of the event keeps it. Do not put the removed data in it. */
  readonly reason: string;
  /** This time is the time of the redaction. The default is the time of the clock in ISO 8601. */
  readonly at?: string | undefined;
}

/** A redacted event: the stub that the log keeps in place of the body, with the id, the type and the position of the event. */
export interface Redaction {
  /** This value is the position of the event. It does not change. */
  readonly seq: number;
  readonly id: string;
  readonly type: string;
  /** This time is the time of the event. */
  readonly at: string;
  /** This text is the reason of the redaction. */
  readonly reason: string;
  /** This time is the time of the redaction. */
  readonly redactedAt: string;
}

/** An open log. */
export interface EventLog<E extends LogRecord> {
  /** This function gives the events of the log, in the order of the log. It does not give a redacted event. */
  read(options?: ReadOptions): Generator<E>;
  /** This function gives the events of the log with their positions, in the order of the log. It does not give a redacted event. */
  entries(options?: ReadOptions): Generator<LogEntry<E>>;
  /**
   * This function gives the event with an id and its position. It gives `undefined` when the log does not have the id, or
   * when the event is redacted.
   */
  get(id: string): LogEntry<E> | undefined;
  /**
   * This function gives the position of the last event, or 0 for an empty log. A read after it gives only new events. A
   * prune or a redaction does not lower the head.
   */
  head(): number;
  /**
   * This function appends one event. An event that the log has already changes nothing. `accept` gets only an event with
   * a new id, before the write. The default `accept` accepts each event. The log does not give the event to the `parse` of
   * its options. Thus parse an event from outside before its append, because a read throws for an event that is not valid.
   */
  append<P = never>(event: E, accept?: Accept<E, P>): Appended<E, P>;
  /** This function does `append` for each event, in one transaction, and gives the result of each event in order. */
  appendAll<P = never>(events: Iterable<E>, accept?: Accept<E, P>): Appended<E, P>[];
  /** This function gives the count of events in the log. It does not count a redacted event. */
  count(): number;
  /**
   * This function gives the count of events of each type in the log, in the order of the types. It reads the index of the
   * types, not the bodies. Thus a caller that reads only some types can count the events of the other types. It does not
   * count a redacted event.
   */
  counts(): ReadonlyMap<string, number>;
  /**
   * This function removes the events with a time at or before `through`, in the order of the log, in one transaction. It
   * gives the record of the prune, and the log keeps the record.
   *
   * - The prune does not remove the event at the head. Thus the head does not go down, and the log gives no position two
   *   times.
   * - The prune raises the low-water time of its types. A complete prune raises it to `through`. A prune that is not
   *   complete raises the low-water time of each type to the latest time of an event that it removed.
   * - The prune removes a redacted event in its range too.
   * - A prune that removes no event, and that repeats the last prune, writes nothing. It gives the record of the last prune.
   *
   * To prune in small steps, give a `limit`, and repeat the prune while the result has the `stop` `limit`.
   */
  prune(options: PruneOptions): Pruned;
  /** This function gives the record of each prune, in order. */
  prunes(): PruneRecord[];
  /**
   * This function gives the low-water time of a type, or `undefined` when no prune touched the type. A prune can have
   * removed the events of the type at or before this time. An append of such an event gives `pruned`.
   */
  lowWater(type: string): string | undefined;
  /**
   * This function replaces the body of one event with a stub: the reason and the time of the redaction. The event keeps
   * its id, its type, its time and its position. A read does not give it, and an append of its id gives `redacted`.
   *
   * The function gives the redaction, or `undefined` when the log does not have the id. A second redaction of an event
   * changes nothing and gives the first redaction.
   *
   * The log turns the pragma `secure_delete` on for its connection. Thus its writes leave no old body in the free space of
   * the file. Two places can keep a copy of the body:
   *
   * - The database file and its WAL file keep it until a checkpoint. Do a checkpoint with the mode `TRUNCATE` after the
   *   redaction. When its result has `busy`, a different connection held the files. Then do the checkpoint again later.
   * - A file that a connection wrote with `secure_delete` off can have it in its free space. Version 0.10.11 and earlier
   *   of this package wrote such files. Do `eraseFreeSpace` one time after the redaction.
   *
   * The snapshot of a fold and each copy of the file also keep the data. Do `clear` on the snapshot.
   */
  redact(id: string, options: RedactOptions): Redaction | undefined;
  /** This function gives each redacted event, in the order of the log. */
  redactions(): Redaction[];
  /**
   * This function makes a broken log usable again. A failed call breaks the log only after it gave an event to `accept` or
   * started to write. The function throws a `BrokenLogError` when the rollback of the failed write did
   * not end, and then the log stays broken. After it, the caller replays the log, so its state is equal to the file again.
   */
  recover(): void;
}

/** The low-water time of one type, or of each type when `type` is `undefined`. */
export interface LowWater {
  readonly type: string | undefined;
  readonly at: string;
}

/** The facts of the prunes and the redactions of a different log that a restore writes into a log. */
export interface Erasures {
  readonly prunes: readonly PruneRecord[];
  readonly lowWaters: readonly LowWater[];
  /** This value is the count of stubs that the restore wrote before with `redacted`. It is a fact of the span. */
  readonly redacted: number;
}

/** The writes of a salvage that `append` cannot do. Each function does one transaction, and a second call with the same values changes nothing. */
export interface LogRestore {
  /** This function writes a stub for each redaction, after the last event. An event of the log with the id of a stub becomes redacted. */
  redacted(redactions: readonly Redaction[]): void;
  /**
   * This function writes the prune records, and raises the low-water times. It gives the count of records that the log did
   * not have. A record keeps the positions of the different log.
   */
  erasures(erasures: Erasures): number;
}

/** The key of the restore of a log. The entries of the package do not export it: only the salvage uses it. */
export const RESTORE: unique symbol = Symbol("the restore of a log");

/** A log with its restore. A copy of a log with a spread keeps the restore. */
export interface RestorableLog {
  readonly [RESTORE]: LogRestore;
}

/** The error of a call to a broken log. `stuck` is true when the rollback of the failed write did not end. */
export class BrokenLogError extends Error {
  override readonly name = "BrokenLogError";
  readonly stuck: boolean;

  constructor(message: string, stuck: boolean, cause: unknown) {
    super(message, { cause });
    this.stuck = stuck;
  }
}

/** The options of `eventLog`. */
export interface EventLogOptions<E> {
  /**
   * This value changes a stored JSON value into an event. It is a function that throws on a value that is not an event,
   * or a validator of the Standard Schema. A schema of zod 4 is such a validator. The log uses it when it reads a stored event.
   */
  readonly parse: Parse<E>;
  /** This value is the name of the table of the log. The default is `events`. A file can have many logs in different tables. */
  readonly table?: string | undefined;
  /** This function tells if a new event is equal to the stored event with its id. The default compares the JSON text. */
  readonly equal?: Equal<E> | undefined;
  /**
   * This value tells what a call in a transaction of the caller does. The default is `refuse`: the call throws, and the log
   * does not break. With `savepoint`, the writes of the call become part of the transaction of the caller.
   */
  readonly nested?: Nested | undefined;
}

/**
 * The steps of the schema of a log in a table. Do not change a step: add a new step.
 *
 * - The column `redacted` has the time of the redaction of a redacted event, else `NULL`.
 * - The table `<table>_prunes` has the record of each prune.
 * - The table `<table>_low_water` has the low-water time of each type. A row with `every = 1` applies to each type.
 */
export function logSteps(table: string): readonly string[] {
  return [
    `CREATE TABLE "${table}" (
       seq INTEGER PRIMARY KEY,
       id TEXT NOT NULL UNIQUE,
       at TEXT NOT NULL,
       type TEXT NOT NULL,
       body TEXT NOT NULL
     ) STRICT`,
    `CREATE INDEX "${table}_type" ON "${table}" (type, seq)`,
    `ALTER TABLE "${table}" ADD COLUMN redacted TEXT`,
    `CREATE INDEX "${table}_redacted" ON "${table}" (type) WHERE redacted IS NOT NULL`,
    `CREATE TABLE "${table}_prunes" (
       n INTEGER PRIMARY KEY,
       at TEXT NOT NULL,
       types TEXT,
       through TEXT NOT NULL,
       count INTEGER NOT NULL,
       first INTEGER,
       last INTEGER,
       head INTEGER NOT NULL,
       complete INTEGER NOT NULL
     ) STRICT`,
    `CREATE TABLE "${table}_low_water" (
       every INTEGER NOT NULL,
       type TEXT NOT NULL,
       at TEXT NOT NULL,
       PRIMARY KEY (every, type)
     ) STRICT`,
  ];
}

/** The schema version of a log: the `user_version` of a file of `openEventLog`, or the version of the part `event-log:<table>`. */
export const EVENT_LOG_SCHEMA_VERSION: number = logSteps("events").length;

/** The default name of the table of a log. */
export const DEFAULT_TABLE = "events";

/** The highest count of types that gets a query for each type. A longer list gets one query that reads each event of the range. */
const TYPE_QUERIES = 8;

/** The count of rows in one page of a read. */
const READ_ROWS = 500;

/** This function throws when a name cannot be the table of a log. The salvage of a log uses it too. */
export function checkTable(table: string): void {
  if (!isPlainName(table) || table.toLowerCase() === SCHEMA_VERSIONS_TABLE.toLowerCase()) {
    throw new RangeError(`The table of a log must be a name of letters, digits and underscores, and not ${SCHEMA_VERSIONS_TABLE} or sqlite_*, not ${JSON.stringify(table)}.`);
  }
}

/** This function throws when a value is not a whole number at or above a lowest value. */
function checkWhole(what: string, value: number, lowest: number): void {
  if (!Number.isSafeInteger(value) || value < lowest) throw new RangeError(`${what} must be a whole number of ${String(lowest)} or more, not ${String(value)}.`);
}

/** This function throws when a value is not a text that is not empty. */
function checkText(what: string, value: unknown): void {
  if (typeof value !== "string" || value === "") throw new RangeError(`${what} must be a text that is not empty, not ${JSON.stringify(value)}.`);
}

/** This function throws when the options of a prune are not valid. */
function checkPrune(options: PruneOptions): void {
  checkText("The time through of a prune", options.through);
  if (options.at !== undefined) checkText("The time of a prune", options.at);
  if (options.limit !== undefined) checkWhole("The limit of a prune", options.limit, 1);
  const types: unknown = options.types;
  if (types !== undefined && (!Array.isArray(types) || types.length === 0 || types.some((type) => typeof type !== "string"))) {
    throw new RangeError(`The types of a prune must be a list of one text or more, not ${JSON.stringify(types)}.`);
  }
}

/** The stub of a redacted event, as JSON in its body. */
interface Stub {
  readonly reason: string;
  readonly at: string;
}

/** A row of a log with its position, its fields and its body. */
export interface FullRow {
  readonly seq: number;
  readonly id: string;
  readonly at: string;
  readonly type: string;
  readonly body: string;
  readonly redacted: string | null;
}

/** This function gives the redaction of a row of a redacted event, with the time of the redaction from its column. */
export function redactionOf(row: FullRow, redactedAt: string): Redaction {
  let reason = "";
  try {
    const stub = JSON.parse(row.body) as Partial<Stub>;
    if (typeof stub.reason === "string") reason = stub.reason;
  } catch {
    // A stub that is not JSON gives no reason. The time of the redaction is in its column.
  }
  return { seq: row.seq, id: row.id, type: row.type, at: row.at, reason, redactedAt };
}

/** A row of the table of prune records. */
export interface PruneRow {
  readonly n: number;
  readonly at: string;
  readonly types: string | null;
  readonly through: string;
  readonly count: number;
  readonly first: number | null;
  readonly last: number | null;
  readonly head: number;
  readonly complete: number;
}

/** This function gives the record of a row of the table of prune records. */
export function pruneRecordOf(row: PruneRow): PruneRecord {
  return {
    n: row.n,
    at: row.at,
    types: row.types === null ? undefined : (JSON.parse(row.types) as string[]),
    through: row.through,
    count: row.count,
    first: row.first ?? undefined,
    last: row.last ?? undefined,
    head: row.head,
    complete: row.complete === 1,
  };
}

/** A group of the events of one type that a prune removes. */
interface PruneGroup {
  readonly type: string;
  readonly n: number;
  readonly at: string;
  readonly first: number;
  readonly last: number;
}

/**
 * This function opens a log in a table of a connection of the caller. The log does not close the connection.
 *
 * The log keeps its schema version in the part `event-log:<table>` of the file (refer to `migrate`). Thus the app keeps its own
 * tables and its own steps in the same file. A call of the log in a transaction of the caller throws, and the log does not break.
 * With `nested: "savepoint"`, the call is a savepoint of that transaction. Then the app writes its tables and the events in
 * one transaction. When the transaction of the caller rolls back, the events roll back too, and the caller undoes its state.
 *
 * The state of the caller and the file stay equal: `accept` comes before the write. A write or an `accept` can fail with an
 * error. Then the transaction rolls back, and the log is broken. Each later call throws a `BrokenLogError` until `recover`.
 * The state of the caller can keep the events of the failed write, so the caller replays the log after `recover`.
 *
 * The log also keeps the tables `<table>_prunes` and `<table>_low_water`. Do not give a table of the app such a name.
 *
 * The log turns the pragma `secure_delete` on for the main database of the connection, and it stays on. SQLite then writes
 * zeros over each removed row, also in the tables of the app. A delete of many rows thus writes more pages.
 *
 * @param db - The connection. Set its pragmas with `openDatabase`.
 * @param options - The parse of the events, the table, the equality of events and the behavior in a transaction of the caller.
 */
export function eventLog<E extends LogRecord>(db: SqlConnection, options: EventLogOptions<E>): EventLog<E> {
  const table = options.table ?? DEFAULT_TABLE;
  checkTable(table);
  migrate(db, logSteps(table), { part: `event-log:${table}`, name: `log ${table}` });
  return attach(db, table, parseFunction(options.parse), options.equal, options.nested ?? "refuse");
}

/** This function makes the log object on a table with a current schema. `openEventLog` uses it too. */
export function attach<E extends LogRecord>(db: SqlConnection, table: string, parse: (value: unknown) => E, equal: Equal<E> | undefined, nested: Nested): EventLog<E> & RestorableLog {
  // SQLite moves rows between pages when a page is full, and a move with secure_delete off leaves the old bytes in free
  // space. A redaction cannot find such a copy. Thus the setting is on for each write of the log, not only for a redaction.
  db.exec("PRAGMA main.secure_delete = ON");
  const insert = db.prepare(`INSERT INTO "${table}" (id, at, type, body) VALUES (?, ?, ?, ?)`);
  const byId = db.prepare(`SELECT seq, id, at, type, body, redacted FROM "${table}" WHERE id = ?`);
  const readPage = db.prepare(`SELECT seq, body FROM "${table}" WHERE seq > ? AND (? IS NULL OR type IN (SELECT value FROM json_each(?))) AND redacted IS NULL ORDER BY seq LIMIT ?`);
  /**
   * This function gives one query for each type, and SQLite merges them in the order of the log. Each query reads only the
   * events of its type on the index (type, seq). Thus the cost does not grow with the events of the other types.
   */
  const byType = (columns: string, count: number, where: string): string =>
    `${Array.from({ length: count }, () => `SELECT ${columns} FROM "${table}" INDEXED BY "${table}_type" WHERE type = ? AND ${where}`).join(" UNION ALL ")} ORDER BY seq LIMIT ?`;
  /** The statements of the reads with types, by the count of types. */
  const typePages = new Map<number, SqlStatement>();
  const typePage = (count: number): SqlStatement => {
    const ready = typePages.get(count) ?? db.prepare(byType("seq, body", count, "seq > ? AND redacted IS NULL"));
    typePages.set(count, ready);
    return ready;
  };
  const headSql = `SELECT COALESCE(MAX(seq), 0) AS head FROM "${table}"`;
  const lowWaterOf = db.prepare(`SELECT at FROM "${table}_low_water" WHERE (every = 1 OR (every = 0 AND type = ?)) AND at >= ? ORDER BY at DESC LIMIT 1`);
  // The range of a prune: a time, then the list of types two times, or NULL two times for each type
  const range = `at <= ? AND (? IS NULL OR type IN (SELECT value FROM json_each(?)))`;
  // The prune keeps the event at the head: SQLite then gives the next event the position after the head, so the head does
  // not go down and the log gives no position two times. The parameter after the range is the head.
  const removable = `SELECT seq, type, at FROM "${table}" WHERE ${range} AND seq < ? ORDER BY seq LIMIT ?`;
  const groupsOf = (rows: string): string => `SELECT type, count(*) AS n, max(at) AS at, min(seq) AS first, max(seq) AS last FROM (${rows}) GROUP BY type ORDER BY type`;
  const nextInRange = `SELECT 1 AS one FROM "${table}" WHERE ${range} AND seq > ? AND seq < ? LIMIT 1`;
  const lastPrune = `SELECT n, at, types, through, count, first, last, head, complete FROM "${table}_prunes" ORDER BY n DESC LIMIT 1`;
  const raiseLowWater = db.prepare(`INSERT INTO "${table}_low_water" (every, type, at) VALUES (?, ?, ?) ON CONFLICT (every, type) DO UPDATE SET at = max(at, excluded.at)`);
  const insertPrune = db.prepare(`INSERT INTO "${table}_prunes" (at, types, through, count, first, last, head, complete) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const redactRow = db.prepare(`UPDATE "${table}" SET body = ?, redacted = ? WHERE seq = ?`);
  /** The error of a failed write. A broken log refuses each call until `recover`. A thrown value can be `undefined`, thus it is in an object. */
  let broken: { readonly error: unknown } | undefined;
  /** The error of a rollback that did not end. A log with this error cannot recover. */
  let stuck: { readonly error: unknown } | undefined;
  /** This value is true when the transaction of the failed write was open after its rollback. */
  let leftOpen = false;
  /** This value is true when the call gave an event to `accept` or started a write. Only such a call can break the log. */
  let touched = false;
  /** This value is true after the first write that SQLite did not refuse. */
  let writable = false;
  const onRollbackError = (error: unknown): void => {
    stuck = { error };
  };
  const isStuck = (): boolean => stuck !== undefined || (leftOpen && isInTransaction(db));

  function guard(): void {
    if (broken === undefined) return;
    const isOver = isStuck();
    throw new BrokenLogError(`The log is broken by an earlier error. ${isOver ? "Open it again" : "Call recover()"} and replay it.`, isOver, broken.error);
  }

  /**
   * This function comes before each `accept` and each write. SQLite starts a transaction on a read-only database with no
   * error. Thus the first call does a write with no row, and the log refuses the event before `accept` gets it.
   */
  function touch(): void {
    if (!writable) {
      try {
        db.exec(`DELETE FROM "${table}" WHERE 0`);
      } catch (error) {
        if (!/readonly/i.test(error instanceof Error ? error.message : "")) throw error;
        throw new Error(`The log ${table} is open for reading only, so it takes no write.`, { cause: error });
      }
      writable = true;
    }
    touched = true;
  }

  function decode(row: { seq: number; body: string }): E {
    try {
      return parse(JSON.parse(row.body));
    } catch (error) {
      throw new Error(`The event at the position ${String(row.seq)} of the log is not valid.`, { cause: error });
    }
  }

  function write<P>(event: E, accept: Accept<E, P> | undefined): Appended<E, P> {
    const body = JSON.stringify(event);
    const row = byId.get(event.id) as FullRow | undefined;
    if (row !== undefined) {
      if (row.redacted !== null) return { kind: "redacted", seq: row.seq };
      if (equal === undefined && row.body === body) return { kind: "duplicate", seq: row.seq };
      const stored = decode(row);
      if (equal?.(stored, event) === true) return { kind: "duplicate", seq: row.seq };
      return { kind: "conflict", seq: row.seq, stored };
    }
    const low = lowWaterOf.get(event.type, event.at) as { at: string } | undefined;
    if (low !== undefined) return { kind: "pruned", lowWater: low.at };
    touch();
    const problem = accept?.(event);
    if (problem !== undefined) return { kind: "refused", problem };
    const result = insert.run(event.id, event.at, event.type, body);
    return { kind: "added", seq: Number(result.lastInsertRowid) };
  }

  function headNow(): number {
    return (db.prepare(headSql).get() as { head: number }).head;
  }

  /** This function removes the rows of a prune, and gives a group for each type of the removed events. */
  function removeRange(types: readonly string[] | undefined, scope: string | null, through: string, head: number, limit: number): PruneGroup[] {
    const perType = types !== undefined && types.length <= TYPE_QUERIES;
    const groups = (
      perType
        ? db.prepare(groupsOf(byType("seq, type, at", types.length, "at <= ? AND seq < ?"))).all(...types.flatMap((type) => [type, through, head]), limit)
        : db.prepare(groupsOf(removable)).all(through, scope, scope, head, limit)
    ) as PruneGroup[];
    if (groups.length === 0) return groups;
    touch();
    // The first and the last position of each group give the delete the same rows, with no second search for the limit
    if (perType) {
      const remove = db.prepare(`DELETE FROM "${table}" INDEXED BY "${table}_type" WHERE type = ? AND at <= ? AND seq BETWEEN ? AND ?`);
      for (const group of groups) remove.run(group.type, through, group.first, group.last);
    } else {
      const first = Math.min(...groups.map((group) => group.first));
      const last = Math.max(...groups.map((group) => group.last));
      db.prepare(`DELETE FROM "${table}" WHERE ${range} AND seq BETWEEN ? AND ?`).run(through, scope, scope, first, last);
    }
    return groups;
  }

  /** This function tells why a prune is not complete. It gives `undefined` when the range has no event after the prune. */
  function stopOf(types: readonly string[] | undefined, scope: string | null, through: string, head: number, last: number, isFull: boolean): Pruned["stop"] {
    // Only a prune that removed as many events as its limit can leave an event before the head
    if (isFull) {
      const perType = types !== undefined && types.length <= TYPE_QUERIES;
      const next = perType
        ? db.prepare(byType("seq", types.length, "at <= ? AND seq > ? AND seq < ?")).get(...types.flatMap((type) => [type, through, last, head]), 1)
        : db.prepare(nextInRange).get(through, scope, scope, last, head);
      if (next !== undefined) return "limit";
    }
    return db.prepare(`SELECT 1 AS one FROM "${table}" WHERE ${range} AND seq = ?`).get(through, scope, scope, head) === undefined ? undefined : "head";
  }

  function pruneRange(options: PruneOptions, at: string): Pruned {
    const { through } = options;
    const types = options.types === undefined ? undefined : [...new Set(options.types)];
    const scope = options.types === undefined ? null : JSON.stringify(options.types);
    const head = headNow();
    const groups = removeRange(types, scope, through, head, options.limit ?? -1);
    let count = 0;
    let first: number | undefined;
    let last: number | undefined;
    for (const group of groups) {
      count += group.n;
      first = first === undefined ? group.first : Math.min(first, group.first);
      last = last === undefined ? group.last : Math.max(last, group.last);
    }
    const stop = stopOf(types, scope, through, head, last ?? 0, count === options.limit);
    const complete = stop === undefined;
    if (count === 0) {
      // A loop of prunes can repeat a prune that removes nothing. The record of the first one is sufficient.
      const row = db.prepare(lastPrune).get() as PruneRow | undefined;
      if (row?.count === 0 && row.types === scope && row.through === through && row.head === head && row.complete === Number(complete)) {
        return { ...pruneRecordOf(row), stop };
      }
    }
    touch();
    if (!complete) for (const group of groups) raiseLowWater.run(0, group.type, group.at);
    else if (types === undefined) raiseLowWater.run(1, "", through);
    else for (const type of types) raiseLowWater.run(0, type, through);
    const written = insertPrune.run(at, scope, through, count, first ?? null, last ?? null, head, complete ? 1 : 0);
    return { n: Number(written.lastInsertRowid), at, types: options.types === undefined ? undefined : [...options.types], through, count, first, last, head, complete, stop };
  }

  function redactOne(id: string, reason: string, at: string): Redaction | undefined {
    const row = byId.get(id) as FullRow | undefined;
    if (row === undefined) return undefined;
    if (row.redacted !== null) return redactionOf(row, row.redacted);
    touch();
    const stub: Stub = { reason, at };
    const body = JSON.stringify(stub);
    // With secure_delete, SQLite writes zeros over the space of the old body. The app can have turned the setting off.
    const setting = db.prepare("PRAGMA main.secure_delete").get() as { secure_delete?: number | bigint } | undefined;
    const before = Number(setting?.secure_delete ?? 0);
    // A pragma with no schema changes each attached database too
    db.exec("PRAGMA main.secure_delete = 1");
    try {
      redactRow.run(body, at, row.seq);
    } finally {
      // The values are 0 (off), 1 (on) and 2 (fast). The function sets the value of the connection again.
      db.exec(`PRAGMA main.secure_delete = ${String(before === 1 || before === 2 ? before : 0)}`);
    }
    return redactionOf({ ...row, body }, at);
  }

  function restoreRedactions(redactions: readonly Redaction[]): void {
    touch();
    const insertStub = db.prepare(`INSERT INTO "${table}" (id, at, type, body, redacted) VALUES (?, ?, ?, ?, ?)`);
    for (const { id, at, type, reason, redactedAt } of redactions) {
      if (redactOne(id, reason, redactedAt) !== undefined) continue;
      const stub: Stub = { reason, at: redactedAt };
      insertStub.run(id, at, type, JSON.stringify(stub), redactedAt);
    }
  }

  function restoreErasures({ prunes, lowWaters }: Erasures): number {
    touch();
    for (const { type, at } of lowWaters) raiseLowWater.run(type === undefined ? 1 : 0, type ?? "", at);
    // Two prunes in one millisecond can have equal records. Thus the restore counts the equal records that the log had before.
    const had = new Map<string, number>();
    for (const row of db.prepare(`SELECT at, types, through, count, first, last, head, complete FROM "${table}_prunes"`).all() as object[]) {
      const key = JSON.stringify(Object.values(row));
      had.set(key, (had.get(key) ?? 0) + 1);
    }
    const used = db.prepare(`SELECT 1 AS one FROM "${table}_prunes" WHERE n = ?`);
    const insertRecord = db.prepare(`INSERT INTO "${table}_prunes" (n, at, types, through, count, first, last, head, complete) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    let written = 0;
    for (const { n, at, types, through, count, first, last, head, complete } of prunes) {
      // A complete prune gives its time to its types. Thus the records replace low-water times that are not readable.
      if (complete) for (const type of types ?? [undefined]) raiseLowWater.run(type === undefined ? 1 : 0, type ?? "", through);
      const row = [at, types === undefined ? null : JSON.stringify(types), through, count, first ?? null, last ?? null, head, complete ? 1 : 0] as const;
      const key = JSON.stringify(row);
      const equalBefore = had.get(key) ?? 0;
      had.set(key, equalBefore - 1);
      if (equalBefore > 0) continue;
      insertRecord.run(used.get(n) === undefined ? n : null, ...row);
      written++;
    }
    return written;
  }

  /** This function does the work in one transaction or one savepoint. A failure after the first `touch` breaks the log. */
  function inTransaction<T>(work: () => T): T {
    guard();
    const savepoint = nested === "savepoint" && isInTransaction(db);
    touched = false;
    try {
      return transaction(db, work, { onRollbackError, nested });
    } catch (error) {
      if (touched || stuck !== undefined) {
        broken = { error };
        // A savepoint leaves the transaction of the caller open. Its rollback ended all the same.
        leftOpen = !savepoint && isInTransaction(db);
      }
      throw error;
    }
  }

  function* entries(options: ReadOptions = {}): Generator<LogEntry<E>> {
    guard();
    const after = options.after ?? 0;
    checkWhole("The position after", after, 0);
    if (options.limit !== undefined) checkWhole("The limit of a read", options.limit, 1);
    const list = options.types === undefined ? undefined : [...new Set(options.types)];
    if (list?.length === 0) return;
    const types = list === undefined ? null : JSON.stringify(list);
    const page = (from: number, size: number): { seq: number; body: string }[] =>
      (list === undefined || list.length > TYPE_QUERIES
        ? readPage.all(from, types, types, size)
        : typePage(list.length).all(...list.flatMap((type) => [type, from]), size)) as { seq: number; body: string }[];
    // The read takes pages of rows with all(), not iterate(). On Node.js 22.13, a garbage collection during an iterate()
    // can finalize the statement of the iterator, and the read then stops with ERR_INVALID_STATE.
    let last = after;
    let left = options.limit ?? Number.POSITIVE_INFINITY;
    while (left > 0) {
      const size = Math.min(READ_ROWS, left);
      const rows = page(last, size);
      for (const row of rows) {
        last = row.seq;
        left--;
        yield { seq: row.seq, event: decode(row) };
      }
      if (rows.length < size) return;
    }
  }

  return {
    *read(options) {
      for (const entry of entries(options)) yield entry.event;
    },
    entries,
    get(id) {
      guard();
      const row = byId.get(id) as FullRow | undefined;
      return row === undefined || row.redacted !== null ? undefined : { seq: row.seq, event: decode(row) };
    },
    head() {
      guard();
      return headNow();
    },
    append(event, accept) {
      return inTransaction(() => write(event, accept));
    },
    appendAll(events, accept) {
      return inTransaction(() => {
        const results = [];
        for (const event of events) results.push(write(event, accept));
        return results;
      });
    },
    count() {
      guard();
      // The partial index of the redacted events gives their count with no read of the table
      const sql = `SELECT (SELECT count(*) FROM "${table}") - (SELECT count(*) FROM "${table}" WHERE redacted IS NOT NULL) AS n`;
      return (db.prepare(sql).get() as { n: number }).n;
    },
    counts() {
      guard();
      // One statement reads one state of the file, also when a different connection writes at the same time
      const sql = `SELECT total.type AS type, total.n - COALESCE(less.n, 0) AS n
        FROM (SELECT type, count(*) AS n FROM "${table}" GROUP BY type) AS total
        LEFT JOIN (SELECT type, count(*) AS n FROM "${table}" WHERE redacted IS NOT NULL GROUP BY type) AS less ON less.type = total.type
        WHERE total.n > COALESCE(less.n, 0) ORDER BY total.type`;
      return new Map((db.prepare(sql).all() as { type: string; n: number }[]).map((row) => [row.type, row.n]));
    },
    prune(options) {
      checkPrune(options);
      const at = options.at ?? new Date().toISOString();
      return inOperationSpan(db, { operation: "prune", collection: table }, (span) => {
        const record = inTransaction(() => pruneRange(options, at));
        span.set({ "sqlite.prune.count": record.count, "sqlite.prune.complete": record.complete, "sqlite.log.head": record.head });
        return record;
      });
    },
    prunes() {
      guard();
      const rows = db.prepare(`SELECT n, at, types, through, count, first, last, head, complete FROM "${table}_prunes" ORDER BY n`).all() as PruneRow[];
      return rows.map(pruneRecordOf);
    },
    lowWater(type) {
      guard();
      const sql = `SELECT max(at) AS at FROM "${table}_low_water" WHERE every = 1 OR (every = 0 AND type = ?)`;
      return (db.prepare(sql).get(type) as { at: string | null }).at ?? undefined;
    },
    redact(id, options) {
      checkText("The id of a redaction", id);
      checkText("The reason of a redaction", options.reason);
      if (options.at !== undefined) checkText("The time of a redaction", options.at);
      const at = options.at ?? new Date().toISOString();
      return inOperationSpan(db, { operation: "redact", collection: table }, (span) => {
        const redaction = inTransaction(() => redactOne(id, options.reason, at));
        span.set(redaction === undefined ? { "sqlite.redaction.found": false } : { "sqlite.redaction.found": true, "sqlite.log.position": redaction.seq, "sqlite.redaction.at": redaction.redactedAt });
        return redaction;
      });
    },
    redactions() {
      guard();
      const rows = db.prepare(`SELECT seq, id, at, type, body, redacted FROM "${table}" WHERE redacted IS NOT NULL ORDER BY seq`).all() as FullRow[];
      return rows.map((row) => redactionOf(row, row.redacted ?? ""));
    },
    recover() {
      if (broken === undefined) return;
      if (isStuck()) throw new BrokenLogError("The rollback of the failed write did not end. Open the log again and replay it.", true, (stuck ?? broken).error);
      broken = undefined;
    },
    [RESTORE]: {
      redacted(redactions) {
        inTransaction(() => {
          restoreRedactions(redactions);
        });
      },
      erasures(erasures) {
        return inOperationSpan(db, { operation: "restore", collection: table }, (span) => {
          const written = inTransaction(() => restoreErasures(erasures));
          span.set({ "sqlite.restore.prunes": written, "sqlite.restore.low_waters": erasures.lowWaters.length, "sqlite.restore.redactions": erasures.redacted });
          return written;
        });
      },
    },
  };
}
