// The cost of the reads and the prunes of some types: each query reads only the events of its types, and not the full log.
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { eventLog, type EventLog, type LogRecord } from "./event-log.ts";

const parse = (value: unknown): LogRecord => value as LogRecord;
const at = (n: number): string => new Date(Date.UTC(2026, 11, 1) + n * 1000).toISOString();

/** This function gives a log that keeps the text of each statement that it compiles, and the count of its virtual machine steps. */
function open(): { log: EventLog<LogRecord>; db: DatabaseSync; compiled: string[] } {
  const db = new DatabaseSync(":memory:");
  const compiled: string[] = [];
  const traced = {
    exec: (sql: string) => db.exec(sql),
    prepare: (sql: string) => {
      compiled.push(sql);
      return db.prepare(sql);
    },
    get isTransaction() {
      return db.isTransaction;
    },
  };
  return { log: eventLog(traced, { parse }), db, compiled };
}

/** This function gives the steps of the plan of a statement. */
const plan = (db: DatabaseSync, sql: string): string[] => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((row) => row.detail);

/** This function gives each statement that reads or deletes the events, and whose plan reads all of them. */
function scans(db: DatabaseSync, statements: readonly string[]): string[] {
  return statements.filter((sql) => /"events"/.test(sql) && plan(db, sql).some((step) => /^SCAN events|USE TEMP B-TREE FOR ORDER BY|INTEGER PRIMARY KEY \(rowid[<>]/.test(step)));
}

describe("the plans of a log", () => {
  it("reads the events of some types on the index of the types, in the order of the log", () => {
    const { log, db, compiled } = open();
    log.appendAll(Array.from({ length: 3000 }, (_, n) => ({ id: `e${String(n)}`, at: at(n), type: n % 1000 === 0 ? "rare" : n % 2 === 0 ? "a" : "b" })));
    compiled.length = 0;
    const seqs = (types: readonly string[], limit?: number): number[] => [...log.entries({ types, limit, after: 1 })].map((entry) => entry.seq);
    expect(seqs(["rare"])).toEqual([1001, 2001]);
    expect(seqs(["rare", "b", "rare"], 1200)).toEqual(Array.from({ length: 3000 }, (_, n) => n + 1).filter((n) => n > 1 && (n % 2 === 0 || n % 1000 === 1)).slice(0, 1200));
    expect(seqs([])).toEqual([]);
    expect(seqs(["rare", ...Array.from({ length: 20 }, (_, n) => `x${String(n)}`)])).toEqual([1001, 2001]);
    expect(compiled.length).toBe(2);
    expect(scans(db, compiled)).toEqual([]);
    db.close();
  });

  it("prunes some types in small steps with no read of the events of the other types", () => {
    const { log, db, compiled } = open();
    log.appendAll(Array.from({ length: 2000 }, (_, n) => ({ id: `e${String(n)}`, at: at(n), type: n % 100 === 0 ? "rare" : n % 2 === 0 ? "a" : "b" })));
    compiled.length = 0;
    let steps = 0;
    for (let stop: string | undefined = "limit"; stop === "limit"; steps++) stop = log.prune({ through: at(1500), types: ["rare", "b"], limit: 200 }).stop;
    expect(steps).toBe(4);
    expect(log.counts()).toEqual(new Map([["a", 980], ["b", 250], ["rare", 4]]));
    expect(scans(db, [...new Set(compiled)].filter((sql) => !sql.startsWith("SELECT type, n") && !/total/.test(sql)))).toEqual([]);
    db.close();
  });

  it("ends a loop of prunes at the event at the head, and keeps one record of the prunes that remove nothing", () => {
    const { log, db } = open();
    log.appendAll([0, 1, 2].map((n) => ({ id: `e${String(n)}`, at: at(n), type: "a" })));
    const results = Array.from({ length: 5 }, () => log.prune({ through: at(9), limit: 1 }));
    expect(results.map((each) => [each.n, each.count, each.stop, each.complete])).toEqual([[1, 1, "limit", false], [2, 1, "head", false], [3, 0, "head", false], [3, 0, "head", false], [3, 0, "head", false]]);
    expect(log.prunes()).toHaveLength(3);
    // A new event makes a next prune useful, and it gets its record
    log.append({ id: "e3", at: at(10), type: "a" });
    expect(log.prune({ through: at(9), limit: 1 })).toMatchObject({ n: 4, count: 1, complete: true, stop: undefined });
    db.close();
  });
});
