/**
 * The read of the rows of a log in a broken file. The read goes through the table one time in order, thus it does not
 * trust the row numbers. After a broken page, it seeks the next row that SQLite can read.
 *
 * An index of the table has each position too. The read compares its positions with that index, because SQLite does not
 * report each fault in a read. The function `salvageEventLog` uses this module.
 *
 * @packageDocumentation
 */
import { errorMessage } from "@mark1russell7/text";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { FullRow } from "./event-log.ts";
import { sqliteFault } from "./faults.ts";

/** A list of positions as ranges: the first and the last position of each range, in order, with a gap between two ranges. */
type Ranges = [from: number, to: number][];

/** A row of a broken log. Its position is `null` when the number is not a position of a log. */
type BrokenRow = Omit<FullRow, "seq"> & { readonly position: number | null };

/** The result of the read: the count of the positions with no readable row, and `true` when that count is not certain. */
export interface BrokenRead {
  readonly lost: number;
  readonly uncertain: boolean;
}

/** In a part with no readable row, each step grows by this part of the distance from its start. Thus a large part has few seeks. */
const GROWTH = 1000;

/** The most ranges that get a text of their own in the problems. */
const TOLD = 20;

/** This value tells that SQLite could not read the row. */
const FAULT: unique symbol = Symbol("a fault of a broken file");

/** This function tells if an error is a fault of a broken file. A number out of the range of JavaScript is such a fault. */
export function isBrokenFile(error: unknown): boolean {
  return sqliteFault(error)?.action === "quarantine" || (error as { code?: unknown } | null | undefined)?.code === "ERR_OUT_OF_RANGE";
}

/** The statements with an iterator in progress. */
const active = new Set<StatementSync>();

/**
 * This function gives the rows of a statement one at a time. On Node.js 22.13, a garbage collection can finalize the
 * statement of an iterator that no value holds. Thus the function keeps the statement until the end of the rows.
 */
export function* rowsOf<T>(statement: StatementSync, ...values: readonly number[]): Generator<T, undefined> {
  active.add(statement);
  try {
    yield* statement.iterate(...values) as unknown as Iterable<T>;
    return undefined;
  } finally {
    active.delete(statement);
  }
}

/** This function gives the ranges in order, and joins two ranges with no gap between them. */
function joined(ranges: Readonly<Ranges>): Ranges {
  const result: Ranges = [];
  for (const [from, to] of [...ranges].sort(([a], [b]) => a - b)) {
    const last = result.at(-1);
    if (last !== undefined && from <= last[1] + 1) last[1] = Math.max(last[1], to);
    else result.push([from, to]);
  }
  return result;
}

/** This function gives the positions of `all` that are not in `without`. Each list is a result of {@link joined}. */
function difference(all: Readonly<Ranges>, without: Readonly<Ranges>): Ranges {
  const result: Ranges = [];
  let at = 0;
  for (const [first, to] of all) {
    let from = first;
    while ((without[at]?.[1] ?? Infinity) < from) at++;
    for (let n = at; from <= to; n++) {
      const [start, end] = without[n] ?? [Infinity, Infinity];
      if (start > from) result.push([from, Math.min(to, start - 1)]);
      from = end + 1;
    }
  }
  return result;
}

/** This function gives the count of the positions of a list. */
const sizeOf = (ranges: Readonly<Ranges>): number => ranges.reduce((sum, [from, to]) => sum + to - from + 1, 0);

/**
 * This function gives the positions of a log from an index of its table, or the error of the last index. The index on
 * the type comes first, and then the index of the ids.
 */
function indexedPositions(db: DatabaseSync, table: string): Ranges | { readonly error: unknown } {
  let last: unknown;
  for (const index of [`${table}_type`, `sqlite_autoindex_${table}_1`]) {
    try {
      const sql = `SELECT min(seq) AS low, max(seq) AS high
        FROM (SELECT seq, dense_rank() OVER (ORDER BY seq) AS n FROM "${table}" INDEXED BY "${index}" WHERE seq BETWEEN 1 AND ${String(Number.MAX_SAFE_INTEGER)})
        GROUP BY seq - n ORDER BY low`;
      return (db.prepare(sql).all() as { low: number; high: number }[]).map(({ low, high }) => [low, high]);
    } catch (error) {
      if (!isBrokenFile(error) && sqliteFault(error)?.kind !== "sql") throw error;
      last = error;
    }
  }
  return { error: last };
}

/**
 * This function reads each readable row of a log in a broken file, and gives each one to `take` in the order of the table.
 *
 * @param db - The connection to the broken file.
 * @param table - The table of the log.
 * @param redacted - The SQL of the column of redactions. A log of an old version does not have it.
 * @param take - The function that gets each row. A row with a number that is not a position has the position 0.
 * @param problems - The list that gets the text of each problem.
 */
export function readBrokenLog(db: DatabaseSync, table: string, redacted: string, take: (row: FullRow) => void, problems: string[]): BrokenRead {
  const index = indexedPositions(db, table);
  const known = Array.isArray(index) ? index : undefined;
  if (known === undefined) problems.push(`No index of the log is readable, so the count of the lost events is not certain: ${errorMessage((index as { error: unknown }).error)}`);
  const position = `CASE WHEN rowid BETWEEN 1 AND ${String(Number.MAX_SAFE_INTEGER)} THEN rowid END AS position`;
  const columns = `${position}, id, at, type, body, ${redacted}`;
  let whole: StatementSync;
  let rest: StatementSync;
  let first: StatementSync;
  try {
    whole = db.prepare(`SELECT ${columns} FROM "${table}" NOT INDEXED ORDER BY rowid`);
    rest = db.prepare(`SELECT ${columns} FROM "${table}" NOT INDEXED WHERE rowid >= ? ORDER BY rowid`);
    first = db.prepare(`SELECT ${position} FROM "${table}" NOT INDEXED WHERE rowid >= ? ORDER BY rowid LIMIT 1`);
  } catch (error) {
    // A wrong bit in the schema can change the name of a column. A missing table can be a wrong option, thus it is an error.
    if (!isBrokenFile(error) && !errorMessage(error).startsWith("no such column")) throw error;
    problems.push(`The table is not readable: ${errorMessage(error)}`);
    return { lost: sizeOf(known ?? []), uncertain: known === undefined };
  }

  /** The positions of the rows that `take` got. */
  const seen: Ranges = [];
  /** The position of the last row, and the position before the first row that is not in order. */
  let previous = 0;
  let taken = 0;
  let disorder: number | undefined;

  /**
   * This function reads the rows from a position up to the end or a fault, and gives the error of the fault. With
   * `undefined`, it reads the whole table. The first row tells if SQLite found the correct page.
   */
  const readFrom = (from: number | undefined): { readonly fault: unknown } | undefined => {
    const rows = from === undefined ? rowsOf<BrokenRow>(whole) : rowsOf<BrokenRow>(rest, from);
    try {
      for (let count = 0; ; count++) {
        let row: BrokenRow;
        try {
          const step = rows.next();
          if (step.done === true) return undefined;
          row = step.value;
        } catch (error) {
          if (!isBrokenFile(error)) throw error;
          return { fault: error };
        }
        const { position: at, ...fields } = row;
        if (from !== undefined && count === 0 && at !== null && at < from) return { fault: new Error("SQLite found a wrong page.") };
        if (at === null || at <= previous) disorder ??= previous;
        if (at !== null) {
          previous = at;
          const last = seen.at(-1);
          if (last !== undefined && at === last[1] + 1) last[1] = at;
          else seen.push([at, at]);
        }
        taken++;
        take({ seq: at ?? 0, ...fields });
      }
    } finally {
      rows.return(undefined);
    }
  };
  /** This function gives the position of the first row at or above a position: `undefined` for no row, and `FAULT` for a broken page. */
  const firstAt = (from: number): number | null | undefined | typeof FAULT => {
    try {
      const found = first.get(from) as { readonly position: number | null } | undefined;
      return typeof found?.position === "number" && found.position < from ? FAULT : found?.position;
    } catch (error) {
      if (!isBrokenFile(error)) throw error;
      return FAULT;
    }
  };
  /** This function gives the first position at or above a value that can have a row, or `undefined`. */
  const candidate = (from: number): number | undefined => {
    if (known === undefined) return from <= Number.MAX_SAFE_INTEGER ? from : undefined;
    // The binary search gives the first range that ends at or above the value.
    let low = 0;
    let high = known.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if ((known[middle]?.[1] ?? 0) < from) low = middle + 1;
      else high = middle;
    }
    const range = known[low];
    return range === undefined ? undefined : Math.max(range[0], from);
  };
  /** This function gives the first position at or above a value where SQLite can read again, or `undefined`. */
  const readableFrom = (begin: number): number | undefined => {
    let bad = begin - 1;
    for (let at = candidate(begin); at !== undefined; at = candidate(at + 1 + Math.floor((at - begin) / GROWTH))) {
      if (firstAt(at) === FAULT) {
        bad = at;
        continue;
      }
      // A large step can go over good rows. The search goes back to the last position that fails.
      let good = at;
      while (good - bad > 1) {
        const middle = bad + Math.floor((good - bad) / 2);
        if (firstAt(middle) === FAULT) bad = middle;
        else good = middle;
      }
      return good;
    }
    return undefined;
  };

  /** The positions with no readable row, for a log with no readable index. */
  const unread: Ranges = [];
  let fault = readFrom(undefined);
  if (fault !== undefined) problems.push(`The read in order stopped after the position ${String(previous)}: ${errorMessage(fault.fault)}`);
  for (let tried = 0; fault !== undefined; ) {
    const begin = Math.max(tried, previous) + 1;
    const next = readableFrom(begin);
    if (next === undefined) {
      if (known === undefined) problems.push(`The positions from ${String(begin)} are not readable, and the end of the log is not known.`);
      break;
    }
    if (next > begin) unread.push([begin, next - 1]);
    const before = taken;
    fault = readFrom(next);
    tried = next;
    if (fault !== undefined && before === taken) {
      // The key of the row is readable, but its body is not.
      const row = firstAt(next);
      if (typeof row === "number") tried = row;
      unread.push([tried, tried]);
    }
  }

  const read = joined(seen);
  const gaps = known === undefined ? joined(unread) : difference(known, read);
  const foreign = known === undefined ? 0 : sizeOf(difference(read, known));
  const lost = Math.max(0, sizeOf(gaps) - foreign);
  if (lost > 0) {
    for (const [from, to] of gaps.slice(0, TOLD)) problems.push(from === to ? `The position ${String(from)} is not readable.` : `The positions ${String(from)} to ${String(to)} are not readable.`);
    if (gaps.length > TOLD) problems.push(`${String(gaps.length - TOLD)} more ranges of positions are not readable.`);
  }
  if (disorder !== undefined) problems.push(`The row numbers after the position ${String(disorder)} are not in order. The salvage kept each event in the order of the table.`);
  if (foreign > 0) problems.push(`The index of the log does not have the positions of ${String(foreign)} events. The salvage kept them.`);
  return { lost, uncertain: known === undefined || (foreign > 0 && gaps.length > 0) };
}
