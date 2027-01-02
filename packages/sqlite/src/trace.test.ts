// The trace of a connection with no OpenTelemetry: the facts of a SQL text, and the calls of a trace from each
// statement and each transaction. Each test is a probe of one class of bug: a fact that holds a literal, a statement
// that gives no span or two spans, a span that does not end, or a transaction of the wrong kind.

import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { openDatabase } from "./database.ts";
import { sqliteFault } from "./faults.ts";
import { readTransaction, syncedTransaction, transaction } from "./transaction.ts";
import { statementFacts, traceConnection, type SqlTrace, type StatementFacts, type TransactionFacts } from "./trace.ts";

describe("statementFacts", () => {
  it.each([
    ["SELECT * FROM events WHERE id = ?", "SELECT", "events", "SELECT events"],
    ["select count(*) from main.events", "SELECT", "main.events", "SELECT main.events"],
    ['SELECT a FROM "Odd Name" AS o JOIN b ON 1', "SELECT", '"Odd Name"', 'SELECT "Odd Name"'],
    ['INSERT INTO "events" (id) VALUES (?)', "INSERT", "events", "INSERT events"],
    ['SELECT id FROM "main"."events"', "SELECT", "main.events", "SELECT main.events"],
    ["DELETE FROM [events]", "DELETE", "events", "DELETE events"],
    ["UPDATE `events` SET n = 1", "UPDATE", "events", "UPDATE events"],
    ['SELECT a FROM "1st"', "SELECT", '"1st"', 'SELECT "1st"'],
    ["SELECT x FROM (SELECT 1 AS x)", "SELECT", undefined, "SELECT"],
    ["SELECT 1", "SELECT", undefined, "SELECT"],
    ["INSERT INTO log (a, b) VALUES (?, ?)", "INSERT", "log", "INSERT log"],
    ["INSERT OR REPLACE INTO kv VALUES (:k, :v)", "INSERT", "kv", "INSERT kv"],
    ["REPLACE INTO kv VALUES (1, 2)", "REPLACE", "kv", "REPLACE kv"],
    ["UPDATE OR IGNORE items SET n = n + 1", "UPDATE", "items", "UPDATE items"],
    ["DELETE FROM [old rows] WHERE at < 5", "DELETE", "[old rows]", "DELETE [old rows]"],
    ["WITH recent AS (SELECT * FROM events) SELECT * FROM recent", "SELECT", "recent", "SELECT recent"],
    ["WITH r AS (SELECT 1) DELETE FROM t WHERE id IN r", "DELETE", "t", "DELETE t"],
    ["SELECT a IS DISTINCT FROM b FROM t", "SELECT", "t", "SELECT t"],
    ["SELECT a IS NOT DISTINCT FROM 1, b IS DISTINCT FROM c FROM main.t", "SELECT", "main.t", "SELECT main.t"],
    ["SELECT DISTINCT a FROM t", "SELECT", "t", "SELECT t"],
    ["SELECT 1 IS DISTINCT FROM 2", "SELECT", undefined, "SELECT"],
    ["CREATE TABLE IF NOT EXISTS t (x)", "CREATE TABLE", "t", "CREATE TABLE t"],
    ["CREATE UNIQUE INDEX i ON t (x)", "CREATE INDEX", "t", "CREATE INDEX t"],
    ["CREATE VIRTUAL TABLE docs USING fts5(body)", "CREATE VIRTUAL TABLE", "docs", "CREATE VIRTUAL TABLE docs"],
    ["DROP TABLE IF EXISTS t", "DROP TABLE", "t", "DROP TABLE t"],
    ["ALTER TABLE t ADD COLUMN y", "ALTER TABLE", "t", "ALTER TABLE t"],
    ["BEGIN IMMEDIATE", "BEGIN IMMEDIATE", undefined, "BEGIN IMMEDIATE"],
    ['ROLLBACK TO "sqlite_savepoint_7"', "ROLLBACK TO", undefined, "ROLLBACK TO"],
    ["PRAGMA main.journal_mode = WAL", "PRAGMA", undefined, "PRAGMA journal_mode"],
    ["  -- a comment\n /* and one more */ select 1 from t", "SELECT", "t", "SELECT t"],
  ])("gives the operation and the table of %j", (sql, operation, collection, summary) => {
    expect(statementFacts(sql)).toEqual({ operation, collection, summary, batchSize: undefined });
  });

  it("gives a batch for a text with more than one statement, and keeps a trigger body or a CASE as one statement", () => {
    expect(statementFacts("CREATE TABLE t (x); INSERT INTO t VALUES (1);")).toEqual({ operation: "BATCH", collection: undefined, summary: "BATCH", batchSize: 2 });
    const trigger = "CREATE TRIGGER g AFTER INSERT ON t BEGIN UPDATE c SET n = CASE WHEN n > 0 THEN n + 1 ELSE 1 END; DELETE FROM q; END";
    expect(statementFacts(trigger)).toMatchObject({ operation: "CREATE TRIGGER", collection: "t", batchSize: undefined });
    expect(statementFacts(`${trigger}; SELECT 1`)).toMatchObject({ operation: "BATCH", batchSize: 2 });
    expect(statementFacts("")).toEqual({ operation: "", collection: undefined, summary: "", batchSize: undefined });
  });

  it("never holds a literal or a parameter, also when the literal looks like SQL", async () => {
    const literal = fc.stringMatching(/^[A-Za-z0-9 _.;()'"-]{1,24}$/).map((text) => `Zq${text}`);
    await fc.assert(
      fc.property(literal, fc.constantFrom("SELECT * FROM t WHERE a = '%'", "INSERT INTO t VALUES ('%', 1)", "UPDATE t SET a = '%'", "DELETE FROM t WHERE a = '%' OR b = X'00'", "SELECT '%' FROM t"), (secret, template) => {
        const sql = template.replaceAll("%", secret.replaceAll("'", "''"));
        expect(JSON.stringify(statementFacts(sql))).not.toContain("Zq");
      }),
    );
    expect(JSON.stringify(statementFacts("SELECT 'FROM secret' FROM t WHERE n = 4242 AND m = $token"))).not.toMatch(/secret|4242|token/);
  });
});

interface Recorded {
  readonly facts: StatementFacts;
  ended: number;
  error: unknown;
}

/** This function gives a trace that records each statement span and each transaction. */
function recorder(): { readonly trace: SqlTrace; readonly statements: Recorded[]; readonly transactions: TransactionFacts[] } {
  const statements: Recorded[] = [];
  const transactions: TransactionFacts[] = [];
  const trace: SqlTrace = {
    statement(facts) {
      const record: Recorded = { facts: facts(), ended: 0, error: undefined };
      statements.push(record);
      return {
        end(error?: unknown) {
          record.ended += 1;
          record.error = error;
        },
      };
    },
    transaction(facts, work) {
      transactions.push(facts);
      return work();
    },
  };
  return { trace, statements, transactions };
}

describe("traceConnection", () => {
  it("opens and ends one span for each run of a statement, and gives no span to the pragmas of the open", () => {
    const { trace, statements } = recorder();
    const db = openDatabase(":memory:", { trace });
    expect(statements).toEqual([]);
    db.exec("CREATE TABLE t (x)");
    const insert = db.prepare("INSERT INTO t VALUES (?)");
    insert.run(1);
    insert.run(2);
    expect(db.prepare("SELECT x FROM t WHERE x = ?").get(2)).toEqual({ x: 2 });
    expect(db.prepare("SELECT x FROM t ORDER BY x").all()).toEqual([{ x: 1 }, { x: 2 }]);
    expect(statements.map((record) => [record.facts.summary, record.ended])).toEqual([
      ["CREATE TABLE t", 1],
      ["INSERT t", 1],
      ["INSERT t", 1],
      ["SELECT t", 1],
      ["SELECT t", 1],
    ]);
    db.close();
  });

  it("gives one span with the error to a statement that does not compile, and no span when the trace is not live", () => {
    const { trace, statements } = recorder();
    const db = openDatabase(":memory:", { trace });
    expect(() => db.prepare("SELECT x FROM missing")).toThrow("no such table");
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatchObject({ facts: { summary: "SELECT missing" }, ended: 1 });
    expect(sqliteFault(statements[0]?.error)?.kind).toBe("sql");
    db.close();
    const quiet = recorder();
    const other = openDatabase(":memory:", { trace: { ...quiet.trace, live: () => false } });
    expect(() => other.prepare("SELECT x FROM missing")).toThrow("no such table");
    expect(quiet.statements).toEqual([]);
    other.close();
  });

  it("ends the span of iterate at the last row, at a break, and at an error", () => {
    const { trace, statements } = recorder();
    const db = openDatabase(":memory:", { trace });
    db.exec("CREATE TABLE t (x); INSERT INTO t VALUES (1), (2), (3)");
    const select = db.prepare("SELECT x FROM t");
    const rows = select.iterate();
    expect(statements.at(-1)?.ended).toBe(0);
    expect([...rows]).toHaveLength(3);
    expect(statements.at(-1)?.ended).toBe(1);
    for (const row of select.iterate()) {
      expect(row).toEqual({ x: 1 });
      break;
    }
    expect(statements.at(-1)?.ended).toBe(1);
    // the helpers of Iterator stay
    expect(select.iterate().toArray()).toHaveLength(3);
    expect(statements.at(-1)?.ended).toBe(1);
    db.close();
  });

  it("gives the error of a statement to its span, and keeps the error", () => {
    const { trace, statements } = recorder();
    const db = openDatabase(":memory:", { trace });
    db.exec("CREATE TABLE t (id PRIMARY KEY)");
    const insert = db.prepare("INSERT INTO t VALUES (?)");
    insert.run(1);
    expect(() => insert.run(1)).toThrow(/UNIQUE/);
    expect(() => db.exec("SELEC 1")).toThrow(/syntax/);
    expect(statements.slice(-2).map((record) => [record.ended, (record.error as Error | undefined)?.message])).toEqual([
      [1, "UNIQUE constraint failed: t.id"],
      [1, 'near "SELEC": syntax error'],
    ]);
    db.close();
  });

  it("runs each statement with no change when the trace gives no span", () => {
    const db = openDatabase(":memory:", { trace: { statement: () => undefined, transaction: (_facts, work) => work() } });
    db.exec("CREATE TABLE t (x); INSERT INTO t VALUES (1)");
    expect(db.prepare("SELECT x FROM t").get()).toEqual({ x: 1 });
    expect([...db.prepare("SELECT x FROM t").iterate()]).toEqual([{ x: 1 }]);
    db.close();
  });

  it("refuses a second trace on one connection", () => {
    const db = openDatabase(":memory:", { trace: recorder().trace });
    expect(() => traceConnection(db, recorder().trace)).toThrow(RangeError);
    db.close();
  });

  it("gives each transaction its kind: write, read, synced, savepoint and a dry run", () => {
    const { trace, transactions, statements } = recorder();
    const db = openDatabase(":memory:", { trace });
    db.exec("CREATE TABLE t (x)");
    transaction(db, () => {
      db.prepare("INSERT INTO t VALUES (1)").run();
      transaction(db, () => db.prepare("INSERT INTO t VALUES (2)").run(), { nested: "savepoint" });
    });
    readTransaction(db, () => db.prepare("SELECT x FROM t").all());
    syncedTransaction(db, () => db.prepare("INSERT INTO t VALUES (3)").run());
    transaction(db, () => db.prepare("DELETE FROM t").run(), { commit: false });
    expect(transactions).toEqual([
      { kind: "write", commit: true },
      { kind: "savepoint", commit: true },
      { kind: "read", commit: true },
      { kind: "synced", commit: true },
      { kind: "write", commit: false },
    ]);
    // the statements of a transaction go through the trace too: BEGIN and COMMIT give the time of the lock and of the sync
    expect(statements.filter((record) => record.facts.operation === "BEGIN IMMEDIATE")).toHaveLength(3);
    expect(db.prepare("SELECT count(*) AS n FROM t").get()).toEqual({ n: 3 });
    db.close();
  });
});
