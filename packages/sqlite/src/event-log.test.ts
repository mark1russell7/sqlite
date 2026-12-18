import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "./database.ts";
import { BrokenLogError, EVENT_LOG_SCHEMA_VERSION, eventLog, type EventLog, type LogRecord } from "./event-log.ts";
import { openEventLog } from "./event-log-file.ts";
import { migrate, SCHEMA_VERSIONS_TABLE, schemaVersion, userVersion } from "./migrate.ts";
import { transaction } from "./transaction.ts";

let folder: string;
let file: string;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "sqlite-event-log-"));
  file = join(folder, "log.db");
});

afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

interface Note extends LogRecord {
  readonly text?: string;
}

const parse = (value: unknown): Note => value as Note;
const note = (id: string, text = id, type = "note"): Note => ({ id, at: "2026-11-08T12:00:00Z", type, text });
const acceptAll = (): undefined => undefined;
const ids = (events: Iterable<Note>): string[] => [...events].map((each) => each.id);

describe("openEventLog", () => {
  it("sets the schema version and the WAL mode", () => {
    openEventLog(file, parse).close();
    const db = new DatabaseSync(file);
    expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: EVENT_LOG_SCHEMA_VERSION });
    expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    db.close();
  });

  it("refuses a file from a newer version", () => {
    const db = new DatabaseSync(file);
    db.exec(`PRAGMA user_version = ${EVENT_LOG_SCHEMA_VERSION + 1}`);
    db.close();
    expect(() => openEventLog(file, parse)).toThrow(new RegExp(`The log has the schema version ${EVENT_LOG_SCHEMA_VERSION + 1}.*newer version`));
  });

  it("opens a file of version 0.1.0 and keeps its events", () => {
    const db = new DatabaseSync(file);
    db.exec(`CREATE TABLE events (
       seq INTEGER PRIMARY KEY,
       id TEXT NOT NULL UNIQUE,
       at TEXT NOT NULL,
       type TEXT NOT NULL,
       body TEXT NOT NULL
     ) STRICT; PRAGMA user_version = 1`);
    db.prepare("INSERT INTO events (id, at, type, body) VALUES (?, ?, ?, ?)").run("a", "2026-11-08T12:00:00Z", "note", JSON.stringify(note("a")));
    db.close();
    const log = openEventLog(file, parse);
    expect(ids(log.read())).toEqual(["a"]);
    log.close();
    const again = new DatabaseSync(file);
    expect(userVersion(again)).toBe(EVENT_LOG_SCHEMA_VERSION);
    expect(again.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'events_type'").get()).toEqual({ name: "events_type" });
    again.close();
  });

  it("gives the same events after a reopen, in order", () => {
    const log = openEventLog(file, parse);
    expect(log.append(note("a"), acceptAll)).toEqual({ kind: "added", seq: 1 });
    expect(log.appendAll([note("b"), note("c")])).toEqual([
      { kind: "added", seq: 2 },
      { kind: "added", seq: 3 },
    ]);
    log.close();
    const again = openEventLog(file, parse);
    expect(ids(again.read())).toEqual(["a", "b", "c"]);
    expect(again.count()).toBe(3);
    expect(again.head()).toBe(3);
    again.close();
  });

  it("counts the events of each type in the order of the types, and a duplicate counts one time", () => {
    const log = openEventLog(file, parse);
    expect(log.counts()).toEqual(new Map());
    log.appendAll([note("a", "a", "spot"), note("b"), note("c", "c", "spot"), note("d", "d", "body"), note("a", "a", "spot")]);
    expect([...log.counts()]).toEqual([
      ["body", 1],
      ["note", 1],
      ["spot", 2],
    ]);
    // The counts give the events of the types that a read leaves out.
    const read = [...log.read({ types: ["note"] })].length;
    expect(log.count() - read).toBe([...log.counts()].filter(([type]) => type !== "note").reduce((sum, [, n]) => sum + n, 0));
    log.close();
  });

  it("does not write a refused event, and gives its problem", () => {
    const log = openEventLog(file, parse);
    const refuseB = (event: Note): string | undefined => (event.id === "b" ? `no ${event.id}` : undefined);
    expect(log.append(note("b"), refuseB)).toEqual({ kind: "refused", problem: "no b" });
    expect(log.appendAll([note("a"), note("b"), note("c")], refuseB)).toEqual([
      { kind: "added", seq: 1 },
      { kind: "refused", problem: "no b" },
      { kind: "added", seq: 2 },
    ]);
    expect(ids(log.read())).toEqual(["a", "c"]);
    log.close();
  });

  it("names the position of an event that does not parse", () => {
    const log = openEventLog(file, parse);
    log.append({ id: "x", at: "2026-11-08T12:00:00Z", type: "bad" });
    log.close();
    const strict = openEventLog(file, (value) => {
      throw new Error(`not an event: ${JSON.stringify(value)}`);
    });
    expect(() => [...strict.read()]).toThrow(/position 1/);
    expect(() => strict.get("x")).toThrow(/position 1/);
    strict.close();
  });

  it("writes nothing of a batch when an accept fails, and then refuses each call", () => {
    const log = openEventLog(file, parse);
    const records = [1, 2, 3].map((n) => note(`r${n}`));
    expect(() =>
      log.appendAll(records, (record) => {
        if (record.id === "r3") throw new Error("a bug");
        return undefined;
      }),
    ).toThrow("a bug");
    expect(() => log.count()).toThrow(/broken/);
    expect(() => log.counts()).toThrow(/broken/);
    expect(() => log.head()).toThrow(BrokenLogError);
    expect(() => log.get("r1")).toThrow(BrokenLogError);
    expect(() => [...log.read()]).toThrow(/broken/);
    expect(() => log.append(note("r4"), acceptAll)).toThrow(/broken/);
    log.close();
    const again = openEventLog(file, parse);
    expect(again.count()).toBe(0);
    again.close();
  });

  it("is usable again after recover, and recover of a log that is not broken does nothing", () => {
    const log = openEventLog(file, parse);
    log.recover();
    const record = note("r1");
    expect(() =>
      log.append(record, () => {
        throw new Error("a bug");
      }),
    ).toThrow("a bug");
    let error: unknown;
    try {
      log.count();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(BrokenLogError);
    expect((error as BrokenLogError).stuck).toBe(false);
    expect((error as BrokenLogError).cause).toEqual(new Error("a bug"));
    log.recover();
    expect(log.count()).toBe(0);
    expect(log.append(record, acceptAll)).toEqual({ kind: "added", seq: 1 });
    expect(log.count()).toBe(1);
    log.close();
  });

  it("breaks on a failed insert after the accept, and recovers with no event of that write", () => {
    const log = openEventLog(file, parse);
    log.append(note("a"), acceptAll);
    // A second connection makes the insert of one event fail after its accept, as a full disk does
    const other = new DatabaseSync(file);
    other.exec("CREATE TRIGGER refuse BEFORE INSERT ON events WHEN NEW.id = 'bad' BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    const accepted: string[] = [];
    const track = (event: Note): undefined => {
      accepted.push(event.id);
      return undefined;
    };
    expect(() => log.appendAll([note("b"), note("bad")], track)).toThrow("disk full");
    expect(accepted).toEqual(["b", "bad"]);
    expect(() => log.count()).toThrow(/broken/);
    log.recover();
    expect(ids(log.read())).toEqual(["a"]);

    other.exec("DROP TRIGGER refuse");
    other.close();
    expect(log.append(note("b"), acceptAll)).toEqual({ kind: "added", seq: 2 });
    expect(log.count()).toBe(2);
    log.close();
  });

  it("is not broken when the write lock is not free at the start", () => {
    const log = openEventLog(file, parse);
    const other = new DatabaseSync(file);
    other.exec("BEGIN IMMEDIATE");
    expect(() => log.append(note("a"), acceptAll)).toThrow(/locked/);
    other.exec("ROLLBACK");
    other.close();
    expect(log.count()).toBe(0);
    expect(log.append(note("a"), acceptAll)).toEqual({ kind: "added", seq: 1 });
    log.close();
  });

  it("gives its options to the connection", () => {
    expect(() => openEventLog(file, parse, { busyTimeoutMs: -1 })).toThrow(RangeError);
    const log = openEventLog(file, parse, { wal: false });
    log.close();
    const db = new DatabaseSync(file);
    expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" });
    db.close();
  });

  it("works with no file", () => {
    const log = openEventLog(":memory:", parse);
    log.append(note("a"), acceptAll);
    expect(log.count()).toBe(1);
    log.close();
  });
});

describe("the log as a grow-only set", () => {
  it("changes nothing for a duplicate, and does not give it to accept", () => {
    const log = openEventLog(":memory:", parse);
    const accepted: string[] = [];
    const track = (event: Note): undefined => {
      accepted.push(event.id);
      return undefined;
    };
    expect(log.append(note("a"), track)).toEqual({ kind: "added", seq: 1 });
    expect(log.append(note("a"), track)).toEqual({ kind: "duplicate", seq: 1 });
    expect(log.appendAll([note("b"), note("a"), note("b")], track)).toEqual([
      { kind: "added", seq: 2 },
      { kind: "duplicate", seq: 1 },
      { kind: "duplicate", seq: 2 },
    ]);
    expect(accepted).toEqual(["a", "b"]);
    expect(log.count()).toBe(2);
    log.close();
  });

  it("reports a conflict, keeps the stored event, and stays usable", () => {
    const log = openEventLog(":memory:", parse);
    log.append(note("a", "first"));
    expect(log.append(note("a", "second"))).toEqual({ kind: "conflict", seq: 1, stored: note("a", "first") });
    expect(log.get("a")).toEqual({ seq: 1, event: note("a", "first") });
    expect(log.append(note("b"))).toEqual({ kind: "added", seq: 2 });
    log.close();
  });

  it("uses the equality of the caller", () => {
    const sameText = (stored: Note, event: Note): boolean => stored.text === event.text;
    const log = openEventLog(":memory:", parse, { equal: sameText });
    log.append(note("a", "x"));
    expect(log.append({ text: "x", type: "note", at: "2026-11-08T12:00:00Z", id: "a" })).toEqual({ kind: "duplicate", seq: 1 });
    expect(log.append(note("a", "y"))).toEqual({ kind: "conflict", seq: 1, stored: note("a", "x") });
    log.close();
  });

  it("compares the JSON text by default, so the order of the keys counts", () => {
    const log = openEventLog(":memory:", parse);
    log.append(note("a", "x"));
    const reordered: Note = { text: "x", type: "note", at: "2026-11-08T12:00:00Z", id: "a" };
    expect(log.append(reordered)).toMatchObject({ kind: "conflict", seq: 1 });
    log.close();
  });
});

describe("reads", () => {
  it("reads after a position, by type and with a limit", () => {
    const log = openEventLog(":memory:", parse);
    log.appendAll([note("a", "a", "report"), note("b", "b", "ack"), note("c", "c", "report"), note("d", "d", "delivery")]);
    expect([...log.entries({ after: 2 })].map((entry) => [entry.seq, entry.event.id])).toEqual([
      [3, "c"],
      [4, "d"],
    ]);
    expect(ids(log.read({ types: ["report"] }))).toEqual(["a", "c"]);
    expect(ids(log.read({ types: ["report", "delivery"], after: 1 }))).toEqual(["c", "d"]);
    expect(ids(log.read({ types: [] }))).toEqual([]);
    expect(ids(log.read({ limit: 2 }))).toEqual(["a", "b"]);
    expect(ids(log.read({ after: 4 }))).toEqual([]);
    log.close();
  });

  it("refuses a bad position or limit", () => {
    const log = openEventLog(":memory:", parse);
    expect(() => [...log.read({ after: -1 })]).toThrow(RangeError);
    expect(() => [...log.read({ after: 1.5 })]).toThrow(RangeError);
    expect(() => [...log.read({ limit: 0 })]).toThrow(RangeError);
    log.close();
  });

  it("gives an event by its id, and the head of the log", () => {
    const log = openEventLog(":memory:", parse);
    expect(log.head()).toBe(0);
    expect(log.get("a")).toBeUndefined();
    log.appendAll([note("a"), note("b")]);
    expect(log.get("b")).toEqual({ seq: 2, event: note("b") });
    expect(log.head()).toBe(2);
    log.close();
  });

  it("reads each event when a garbage collection comes during a long read", { timeout: 60_000 }, () => {
    // On Node.js 22.13, a collection during StatementSync.iterate() can finalize the statement of the iterator. The
    // read loop must be long, so that V8 optimizes it: optimized code does not keep a value that no code reads later.
    setFlagsFromString("--expose-gc");
    const collect = runInNewContext("gc") as () => void;
    expect(typeof collect).toBe("function");
    const total = 50_000;
    const log = openEventLog(":memory:", parse);
    log.appendAll(Array.from({ length: total }, (_, n) => note(`e${String(n + 1)}`, "", n % 2 === 0 ? "even" : "odd")));
    for (let round = 0; round < 2; round++) {
      let read = 0;
      let last = 0;
      for (const entry of log.entries()) {
        read++;
        expect(entry.seq).toBe(last + 1);
        last = entry.seq;
        if (read % 1000 === 0) collect();
      }
      expect(read).toBe(total);
    }
    log.close();
  });

  it("keeps the order, the types and the limit across the pages of a read", () => {
    const log = openEventLog(":memory:", parse);
    log.appendAll(Array.from({ length: 2500 }, (_, n) => note(`e${String(n + 1)}`, "", n % 3 === 0 ? "third" : "other")));
    const thirds = [...log.entries({ types: ["third"], after: 10 })].map((entry) => entry.seq);
    expect(thirds).toEqual(Array.from({ length: 830 }, (_, n) => 13 + 3 * n));
    expect([...log.entries({ after: 100, limit: 1200 })].map((entry) => entry.seq)).toEqual(Array.from({ length: 1200 }, (_, n) => 101 + n));
    expect([...log.entries({ limit: 500 })]).toHaveLength(500);
    expect([...log.entries({ limit: 1000 })]).toHaveLength(1000);
    expect([...log.entries({ after: 2000 })]).toHaveLength(500);
    log.close();
  });

  it("gives a new event to a reader that starts at the head", () => {
    const log = openEventLog(":memory:", parse);
    log.append(note("a"));
    const cursor = log.head();
    log.append(note("b"));
    expect(ids(log.read({ after: cursor }))).toEqual(["b"]);
    log.close();
  });
});

describe("eventLog", () => {
  it("keeps two logs and the tables of the app in one file, each with its own version", () => {
    const db = openDatabase(file);
    migrate(db, ["CREATE TABLE health (source TEXT PRIMARY KEY, state TEXT NOT NULL) STRICT"], { part: "app" });
    const reports = eventLog(db, { parse, table: "reports" });
    const acks = eventLog(db, { parse, table: "acks" });
    reports.append(note("r1"));
    acks.append(note("k1"));
    acks.append(note("r1"));
    expect(ids(reports.read())).toEqual(["r1"]);
    expect(ids(acks.read())).toEqual(["k1", "r1"]);
    expect(schemaVersion(db, "event-log:reports")).toBe(EVENT_LOG_SCHEMA_VERSION);
    expect(schemaVersion(db, "event-log:acks")).toBe(EVENT_LOG_SCHEMA_VERSION);
    expect(schemaVersion(db, "app")).toBe(1);
    expect(userVersion(db)).toBe(0);
    db.close();

    const again = openDatabase(file);
    expect(ids(eventLog(again, { parse, table: "reports" }).read())).toEqual(["r1"]);
    again.close();
  });

  it("uses the table events by default, and does not close the connection", () => {
    const db = openDatabase(":memory:");
    const log = eventLog(db, { parse });
    log.append(note("a"));
    expect(db.prepare("SELECT count(*) AS n FROM events").get()).toEqual({ n: 1 });
    expect("close" in log).toBe(false);
    expect(db.prepare("SELECT 1 AS one").get()).toEqual({ one: 1 });
    db.close();
  });

  it("refuses a table name that is not a plain name", () => {
    const db = openDatabase(":memory:");
    for (const table of ["", "1a", "a b", "a;DROP", "sqlite_x", SCHEMA_VERSIONS_TABLE]) {
      expect(() => eventLog(db, { parse, table })).toThrow(RangeError);
    }
    db.close();
  });

  it("refuses a call in a transaction of the caller, and does not break", () => {
    const db = openDatabase(":memory:");
    const log = eventLog(db, { parse });
    db.exec("BEGIN");
    expect(() => log.append(note("a"))).toThrow(/within a transaction/);
    db.exec("ROLLBACK");
    expect(log.append(note("a"))).toEqual({ kind: "added", seq: 1 });
    db.close();
  });

  describe("with nested: savepoint", () => {
    const open = (): { db: DatabaseSync; log: EventLog<Note> } => {
      const db = openDatabase(":memory:");
      db.exec("CREATE TABLE app (id TEXT)");
      return { db, log: eventLog(db, { parse, nested: "savepoint" }) };
    };
    const appRows = (db: DatabaseSync): number => (db.prepare("SELECT count(*) AS n FROM app").get() as { n: number }).n;

    it("writes the events and the tables of the app in one transaction", () => {
      const { db, log } = open();
      transaction(db, () => {
        db.exec("INSERT INTO app VALUES ('x')");
        expect(log.append(note("a"))).toEqual({ kind: "added", seq: 1 });
        expect(db.isTransaction).toBe(true);
      });
      expect([appRows(db), log.count()]).toEqual([1, 1]);

      expect(() =>
        transaction(db, () => {
          db.exec("INSERT INTO app VALUES ('y')");
          log.append(note("b"));
          throw new Error("the app fails");
        }),
      ).toThrow("the app fails");
      expect([appRows(db), log.count()]).toEqual([1, 1]);
      db.close();
    });

    it("rolls back only a failed write, and the log recovers in the open transaction", () => {
      const { db, log } = open();
      const failure = new Error("accept fails");
      transaction(db, () => {
        db.exec("INSERT INTO app VALUES ('x')");
        log.append(note("a"));
        expect(() =>
          log.append(note("b"), () => {
            throw failure;
          }),
        ).toThrow(failure);
        expect(() => log.count()).toThrow(BrokenLogError);
        log.recover();
        expect(log.append(note("c"))).toEqual({ kind: "added", seq: 2 });
      });
      expect(appRows(db)).toBe(1);
      expect([...log.read()].map((event) => event.id)).toEqual(["a", "c"]);
      db.close();
    });

    it("is a plain transaction when no transaction is in progress", () => {
      const { db, log } = open();
      expect(log.appendAll([note("a"), note("b")]).map((result) => result.kind)).toEqual(["added", "added"]);
      expect(db.isTransaction).toBe(false);
      db.close();
    });
  });
});
