// The prune of a log by type and time, and the redaction of one event. Each test is a probe of one class of bug: a prune
// that lowers the head or gives a position two times, a pruned event that comes back, a prune with no record, a redacted
// event that loses its id or its position, or a redacted body that stays in the file.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "./database.ts";
import { EVENT_LOG_SCHEMA_VERSION, eventLog, type LogRecord } from "./event-log.ts";
import { openEventLog, type EventLogFile } from "./event-log-file.ts";
import { salvageEventLog } from "./recovery.ts";
import { schemaVersion } from "./migrate.ts";

interface Note extends LogRecord {
  readonly text?: string;
}

const parse = (value: unknown): Note => value as Note;
const time = (second: number): string => `2026-12-01T00:00:${String(second).padStart(2, "0")}Z`;
const note = (id: string, second: number, type = "note", text = id): Note => ({ id, at: time(second), type, text });
const ids = (events: Iterable<Note>): string[] => [...events].map((each) => each.id);

let folder: string;
let logs: EventLogFile<Note>[];

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "sqlite-prune-"));
  logs = [];
});

afterEach(() => {
  for (const log of logs) log.close();
  rmSync(folder, { recursive: true, force: true });
});

function open(path = ":memory:"): EventLogFile<Note> {
  const log = openEventLog(path, parse);
  logs.push(log);
  return log;
}

describe("prune", () => {
  it("removes the events through a time, and keeps a record of the prune", () => {
    const log = open();
    log.appendAll([note("a", 1, "x"), note("b", 2, "y"), note("c", 3, "x"), note("d", 4, "x")]);
    const record = log.prune({ through: time(2), at: "P1" });
    expect(record).toEqual({ n: 1, at: "P1", types: undefined, through: time(2), count: 2, first: 1, last: 2, head: 4, complete: true });
    expect(ids(log.read())).toEqual(["c", "d"]);
    expect(log.prunes()).toEqual([record]);
    expect(log.head()).toBe(4);
    expect(log.count()).toBe(2);
    expect(log.counts()).toEqual(new Map([["x", 2]]));
    // a complete prune of each type gives its time to each type, also to a type that the log does not have
    expect(log.lowWater("x")).toBe(time(2));
    expect(log.lowWater("z")).toBe(time(2));
  });

  it("keeps a record of a prune that removes no event", () => {
    const log = open();
    expect(log.prune({ through: time(9), at: "P1" })).toEqual({ n: 1, at: "P1", types: undefined, through: time(9), count: 0, first: undefined, last: undefined, head: 0, complete: true });
    expect(log.prune({ through: time(9), types: ["x"], at: "P2" }).n).toBe(2);
    expect(log.prunes().map((record) => record.at)).toEqual(["P1", "P2"]);
  });

  it("keeps the event at the head, so the head does not go down", () => {
    const log = open();
    log.appendAll([note("a", 1), note("b", 2)]);
    const record = log.prune({ through: time(9) });
    expect(record).toMatchObject({ count: 1, first: 1, last: 1, head: 2, complete: false });
    expect(ids(log.read())).toEqual(["b"]);
    expect(log.head()).toBe(2);
    // the prune is not complete, so the low-water time is the time of the last removed event
    expect(log.lowWater("note")).toBe(time(1));
  });

  it("gives no position two times after a prune", () => {
    const log = open();
    const given: number[] = [];
    const take = (event: Note): void => {
      const result = log.append(event);
      expect(result.kind).toBe("added");
      if (result.kind === "added") given.push(result.seq);
    };
    take(note("a", 1));
    take(note("b", 2));
    take(note("c", 3));
    log.prune({ through: time(59) });
    take(note("d", 50));
    log.prune({ through: time(59) });
    take(note("e", 55));
    expect(given).toEqual([1, 2, 3, 4, 5]);
    expect(new Set(given).size).toBe(given.length);
    expect(log.head()).toBe(5);
  });

  it("removes only the events of its types, and raises only their low-water times", () => {
    const log = open();
    log.appendAll([note("a", 1, "x"), note("b", 1, "y"), note("c", 2, "x"), note("d", 5, "y")]);
    const record = log.prune({ through: time(2), types: ["x"] });
    expect(record).toMatchObject({ types: ["x"], count: 2, first: 1, last: 3, complete: true });
    expect(ids(log.read())).toEqual(["b", "d"]);
    expect(log.lowWater("x")).toBe(time(2));
    expect(log.lowWater("y")).toBeUndefined();
    expect(log.append(note("late-y", 1, "y"))).toEqual({ kind: "added", seq: 5 });
  });

  it("does not add a pruned event again, and does not call accept", () => {
    const log = open();
    log.appendAll([note("a", 1), note("b", 2), note("c", 5)]);
    log.prune({ through: time(2) });
    let called = 0;
    const accept = (): undefined => {
      called++;
      return undefined;
    };
    expect(log.append(note("a", 1), accept)).toEqual({ kind: "pruned", lowWater: time(2) });
    expect(log.append(note("new", 2), accept)).toEqual({ kind: "pruned", lowWater: time(2) });
    expect(called).toBe(0);
    expect(log.append(note("later", 3), accept)).toEqual({ kind: "added", seq: 4 });
    expect(called).toBe(1);
  });

  it("removes at most the limit, in the order of the log", () => {
    const log = open();
    log.appendAll(["a", "b", "c", "d", "e"].map((id, index) => note(id, index + 1)));
    expect(log.prune({ through: time(9), limit: 2 })).toMatchObject({ count: 2, first: 1, last: 2, complete: false });
    expect(log.lowWater("note")).toBe(time(2));
    expect(log.prune({ through: time(9), limit: 10 })).toMatchObject({ count: 2, first: 3, last: 4, head: 5, complete: false });
    expect(ids(log.read())).toEqual(["e"]);
    expect(log.prunes().map((record) => record.n)).toEqual([1, 2]);
  });

  it("does not lower a low-water time", () => {
    const log = open();
    log.appendAll([note("a", 1), note("b", 5), note("c", 8)]);
    log.prune({ through: time(5) });
    log.prune({ through: time(3) });
    expect(log.lowWater("note")).toBe(time(5));
  });

  it("refuses options that are not valid", () => {
    const log = open();
    expect(() => log.prune({ through: "" })).toThrow(RangeError);
    expect(() => log.prune({ through: time(1), limit: 0 })).toThrow(RangeError);
    expect(() => log.prune({ through: time(1), limit: 1.5 })).toThrow(RangeError);
    expect(() => log.prune({ through: time(1), types: [] })).toThrow(RangeError);
    expect(() => log.prune({ through: time(1), at: "" })).toThrow(RangeError);
    expect(log.prunes()).toEqual([]);
  });

  it("keeps the prunes of each log of a file apart", () => {
    const db = openDatabase(":memory:");
    const reports = eventLog(db, { parse, table: "reports" });
    const acks = eventLog(db, { parse, table: "acks" });
    reports.appendAll([note("a", 1), note("b", 2)]);
    acks.appendAll([note("a", 1), note("b", 2)]);
    reports.prune({ through: time(9) });
    expect(reports.prunes()).toHaveLength(1);
    expect(acks.prunes()).toEqual([]);
    expect(acks.lowWater("note")).toBeUndefined();
    expect(schemaVersion(db, "event-log:reports")).toBe(EVENT_LOG_SCHEMA_VERSION);
    db.close();
  });
});

describe("redact", () => {
  it("replaces the body with a stub, and keeps the id, the type, the time and the position", () => {
    const log = open();
    log.appendAll([note("a", 1), note("b", 2, "x"), note("c", 3)]);
    const redaction = log.redact("b", { reason: "request 7", at: "R1" });
    expect(redaction).toEqual({ seq: 2, id: "b", type: "x", at: time(2), reason: "request 7", redactedAt: "R1" });
    expect(ids(log.read())).toEqual(["a", "c"]);
    expect(ids(log.read({ types: ["x"] }))).toEqual([]);
    expect(log.get("b")).toBeUndefined();
    expect(log.get("c")).toEqual({ seq: 3, event: note("c", 3) });
    expect(log.head()).toBe(3);
    expect(log.count()).toBe(2);
    expect(log.counts()).toEqual(new Map([["note", 2]]));
    expect(log.redactions()).toEqual([redaction]);
  });

  it("does not add a redacted event again", () => {
    const log = open();
    log.appendAll([note("a", 1), note("b", 2)]);
    log.redact("a", { reason: "erase", at: "R1" });
    expect(log.append(note("a", 1))).toEqual({ kind: "redacted", seq: 1 });
    expect(log.append(note("a", 1, "note", "other text"))).toEqual({ kind: "redacted", seq: 1 });
    expect(log.append(note("c", 3))).toEqual({ kind: "added", seq: 3 });
  });

  it("gives redacted for an id that comes again with an earlier time and a different type", () => {
    // A redacted event keeps its id. Thus a second append of that id changes nothing, whatever its body, time and type.
    const log = open();
    expect(log.append(note("c", 2, "x"))).toEqual({ kind: "added", seq: 1 });
    log.redact("c", { reason: "erase", at: "R1" });
    expect(log.append(note("e", 6, "x"))).toEqual({ kind: "added", seq: 2 });
    expect(log.append(note("c", 1, "y", "other text"))).toEqual({ kind: "redacted", seq: 1 });
    expect(log.head()).toBe(2);
    expect(ids(log.read())).toEqual(["e"]);
    expect(log.counts()).toEqual(new Map([["x", 1]]));
    expect(log.redactions().map((each) => [each.seq, each.id, each.type, each.at])).toEqual([[1, "c", "x", time(2)]]);
    expect(log.lowWater("y")).toBeUndefined();
  });

  it("gives the first redaction for a second redaction, and undefined for an id that the log does not have", () => {
    const log = open();
    log.append(note("a", 1));
    const first = log.redact("a", { reason: "erase", at: "R1" });
    expect(log.redact("a", { reason: "again", at: "R2" })).toEqual(first);
    expect(log.redact("missing", { reason: "erase" })).toBeUndefined();
    expect(log.redactions()).toEqual([first]);
  });

  it("keeps the redaction of the event at the head, and the head", () => {
    const log = open();
    log.appendAll([note("a", 1), note("b", 2)]);
    log.redact("b", { reason: "erase" });
    expect(log.head()).toBe(2);
    expect(log.append(note("c", 3))).toEqual({ kind: "added", seq: 3 });
  });

  it("refuses an empty id or reason", () => {
    const log = open();
    log.append(note("a", 1));
    expect(() => log.redact("", { reason: "erase" })).toThrow(RangeError);
    expect(() => log.redact("a", { reason: "" })).toThrow(RangeError);
    expect(log.redactions()).toEqual([]);
  });

  it("keeps no copy of the old body in the file after a TRUNCATE checkpoint", () => {
    const path = join(folder, "log.db");
    const secret = `Zq-secret-${"7731".repeat(600)}`;
    const log = open(path);
    log.appendAll([note("a", 1), note("b", 2, "note", secret), note("c", 3)]);
    log.checkpoint("TRUNCATE");
    expect(readFileSync(path).includes("Zq-secret-")).toBe(true);
    log.redact("b", { reason: "erase" });
    log.checkpoint("TRUNCATE");
    expect(readFileSync(path).includes("Zq-secret-")).toBe(false);
    expect(readFileSync(`${path}-wal`).includes("Zq-secret-")).toBe(false);
  });

  it("restores the secure_delete setting of the connection", () => {
    const db = openDatabase(":memory:");
    const log = eventLog(db, { parse });
    log.append(note("a", 1));
    db.exec("PRAGMA secure_delete = 0");
    log.redact("a", { reason: "erase" });
    expect(db.prepare("PRAGMA secure_delete").get()).toEqual({ secure_delete: 0 });
    db.close();
  });

  it("removes a redacted event in the range of a prune", () => {
    const log = open();
    log.appendAll([note("a", 1), note("b", 2), note("c", 3)]);
    log.redact("a", { reason: "erase" });
    expect(log.prune({ through: time(2) })).toMatchObject({ count: 2, first: 1, last: 2 });
    expect(log.redactions()).toEqual([]);
  });
});

describe("the schema of a log", () => {
  it("adds the column and the tables of prunes and redactions to a file of 0.9", () => {
    const path = join(folder, "old.db");
    const db = new DatabaseSync(path);
    db.exec(`CREATE TABLE events (
       seq INTEGER PRIMARY KEY,
       id TEXT NOT NULL UNIQUE,
       at TEXT NOT NULL,
       type TEXT NOT NULL,
       body TEXT NOT NULL
     ) STRICT; CREATE INDEX events_type ON events (type, seq); PRAGMA user_version = 2`);
    db.prepare("INSERT INTO events (id, at, type, body) VALUES (?, ?, ?, ?)").run("a", time(1), "note", JSON.stringify(note("a", 1)));
    db.close();
    const log = open(path);
    expect(ids(log.read())).toEqual(["a"]);
    log.append(note("b", 2));
    expect(log.redact("a", { reason: "erase" })?.seq).toBe(1);
    expect(log.prune({ through: time(9) }).count).toBe(1);
    expect(log.head()).toBe(2);
  });

  it("salvages a log with no redacted event, and counts each redacted event", () => {
    const path = join(folder, "source.db");
    const source = open(path);
    source.appendAll([note("a", 1), note("b", 2), note("c", 3)]);
    source.redact("b", { reason: "erase" });
    source.checkpoint("TRUNCATE");
    const target = open();
    expect(salvageEventLog(path, target, { parse })).toEqual({ read: 2, added: 2, duplicate: 0, conflict: 0, lost: 0, redacted: 1, problems: [] });
    expect(ids(target.read())).toEqual(["a", "c"]);
  });
});
