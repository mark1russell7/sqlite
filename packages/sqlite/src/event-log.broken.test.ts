// The broken state of a log: which failed call breaks it, and what each error and `recover` tell the caller.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "./database.ts";
import { BrokenLogError, eventLog, type LogRecord } from "./event-log.ts";

interface Note extends LogRecord {
  readonly text?: string;
}

const note = (id: string, text = id): Note => ({ id, at: "2026-12-01T00:00:00.000Z", type: "note", text });
/** This parse refuses an event with the text `old`. */
const parse = (value: unknown): Note => {
  if ((value as Note).text === "old") throw new TypeError("an old form");
  return value as Note;
};

let folder: string;
let db: DatabaseSync;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "sqlite-broken-"));
  db = openDatabase(join(folder, "a.db"), { synchronous: "OFF" });
});

afterEach(() => {
  db.close();
  rmSync(folder, { recursive: true, force: true });
});

describe("a failed call of a log", () => {
  it("breaks the log when accept throws undefined, and the error tells to call recover", () => {
    const log = eventLog(db, { parse });
    expect(() =>
      log.append(note("a"), () => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error
        throw undefined;
      }),
    ).toThrow();
    let thrown: unknown;
    try {
      log.count();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(BrokenLogError);
    expect((thrown as BrokenLogError).stuck).toBe(false);
    expect((thrown as BrokenLogError).message).toBe("The log is broken by an earlier error. Call recover() and replay it.");
    log.recover();
    expect(log.count()).toBe(0);
  });

  it("does not break the log before accept and the first write, and breaks it after them", () => {
    eventLog(db, { parse: (value) => value as Note }).append(note("a", "old"));
    const log = eventLog(db, { parse });
    expect(() => log.append(note("a", "new"))).toThrow("The event at the position 1 of the log is not valid.");
    expect(log.count()).toBe(1);
    // The batch gave the event b to accept before the error, so the state of the caller can have it
    expect(() => log.appendAll([note("b"), note("a", "new")])).toThrow("is not valid");
    expect(() => log.count()).toThrow(BrokenLogError);
  });

  it("refuses each write of a read-only log with one clear error before accept, and its reads continue", () => {
    eventLog(db, { parse }).append(note("a"));
    const reader = openDatabase(join(folder, "a.db"), { readOnly: true });
    try {
      for (const nested of ["refuse", "savepoint"] as const) {
        const log = eventLog(reader, { parse, nested });
        let accepted = 0;
        const accept = (): undefined => void accepted++;
        for (const write of [() => log.append(note("b"), accept), () => log.prune({ through: "3" }), () => log.redact("a", { reason: "erase" })]) {
          expect(write).toThrow("The log events is open for reading only, so it takes no write.");
        }
        expect(accepted).toBe(0);
        expect([...log.read()]).toEqual([note("a")]);
        // An event that the log has already needs no write
        expect(log.append(note("a"))).toEqual({ kind: "duplicate", seq: 1 });
      }
    } finally {
      reader.close();
    }
  });

  it("recovers in a later transaction of the caller, because the failed write rolled back", () => {
    const log = eventLog(db, { parse, nested: "savepoint" });
    const fail = (): never => {
      throw new Error("no");
    };
    expect(() => log.append(note("a"), fail)).toThrow("no");
    db.exec("BEGIN");
    log.recover();
    expect(log.append(note("a"))).toEqual({ kind: "added", seq: 1 });
    expect(() => log.append(note("b"), fail)).toThrow("no");
    log.recover();
    db.exec("COMMIT");
    expect(log.count()).toBe(1);
  });

  it("tells to open the log again when the rollback did not end", () => {
    const failing = {
      exec: (sql: string): void => {
        if (sql === "ROLLBACK") throw new Error("disk I/O error");
        db.exec(sql);
      },
      prepare: (sql: string) => db.prepare(sql),
      get isTransaction() {
        return db.isTransaction;
      },
    };
    const log = eventLog(failing, { parse });
    expect(() =>
      log.append(note("a"), () => {
        throw new Error("no");
      }),
    ).toThrow("no");
    expect(() => log.count()).toThrow("The log is broken by an earlier error. Open it again and replay it.");
    expect(() => log.recover()).toThrow(BrokenLogError);
    db.exec("ROLLBACK");
  });

  it("refuses a number that is not a safe integer, and stays usable", () => {
    const log = eventLog(db, { parse });
    expect(() => log.prune({ through: "3", limit: 2 ** 64 })).toThrow(RangeError);
    expect(() => [...log.read({ after: 2 ** 53 })]).toThrow(RangeError);
    expect(log.count()).toBe(0);
  });
});

describe("the name of the table of a log", () => {
  it("can be a keyword of SQL, and cannot be the table of the schema versions in any case", () => {
    const log = eventLog(db, { parse, table: "order" });
    log.appendAll([note("a"), note("b"), note("c")]);
    log.redact("a", { reason: "erase" });
    expect(log.prune({ through: "2", types: ["note"] }).count).toBe(0);
    expect(log.prune({ through: "3", limit: 1 }).count).toBe(1);
    expect([...log.read({ types: ["note"] })].map((each) => each.id)).toEqual(["b", "c"]);
    expect([log.head(), log.count(), log.redactions().length, log.prunes().length]).toEqual([3, 2, 0, 2]);
    expect(log.counts()).toEqual(new Map([["note", 2]]));
    const reserved = (db.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%versions%'").get() as { name: string }).name;
    for (const table of [reserved, reserved.toUpperCase()]) expect(() => eventLog(db, { parse, table })).toThrow(RangeError);
  });
});
