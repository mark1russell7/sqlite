// The erase of old rows from a database file. Each test is a probe of one class of bug: a body that stays in the free space
// after a page split or a prune, a file of an older version that keeps old bodies, or a snapshot that keeps removed data.
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { context, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "./database.ts";
import { eraseFreeSpace } from "./erase.ts";
import { eventLog, type LogRecord } from "./event-log.ts";
import { openEventLog } from "./event-log-file.ts";
import { openFoldSnapshot } from "./fold-snapshot-file.ts";
import { OPERATION_DURATION, sqliteTrace } from "./otel.ts";
import { transaction } from "./transaction.ts";

interface Note extends LogRecord {
  readonly text: string;
}

const COUNT = 200;
const parse = (value: unknown): Note => value as Note;
const secret = (at: number): string => `Zq-secret-${String(at)}-`;
// The ids have no order, so the index on the ids splits its pages too. The bodies have many sizes.
const note = (at: number): Note => ({
  id: `k${String((at * 7919) % 10_007)}`,
  at: String(100_000 + at),
  type: `t${String(at % 3)}`,
  text: secret(at).padEnd(40 + ((at * 131) % 900), "x"),
});

let folder: string;
let path: string;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "sqlite-erase-"));
  path = join(folder, "log.db");
});

afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

/** This function gives the numbers of the events whose secret is in the file or in its WAL file. */
function left(file = path): number[] {
  const bytes = [readFileSync(file), readFileSync(`${file}-wal`)];
  return Array.from({ length: COUNT }, (_, at) => at).filter((at) => bytes.some((one) => one.includes(secret(at))));
}

describe("a redaction", () => {
  it("keeps the body in the database file while a reader holds it, and the checkpoint tells busy", () => {
    const log = openEventLog(path, parse);
    const reader = openDatabase(path);
    const inFile = (): boolean => readFileSync(path).includes(secret(1));
    try {
      log.append(note(1));
      log.checkpoint("TRUNCATE");
      reader.exec("BEGIN");
      reader.prepare("SELECT count(*) FROM events").get();
      log.redact(note(1).id, { reason: "erase" });
      expect(inFile()).toBe(true);
      expect(log.checkpoint("TRUNCATE").busy).toBe(true);
      expect(inFile()).toBe(true);
      expect(log.eraseFreeSpace().busy).toBe(true);
      expect(inFile()).toBe(true);
      reader.exec("COMMIT");
      expect(log.checkpoint("TRUNCATE").busy).toBe(false);
      expect(left()).toEqual([]);
    } finally {
      reader.close();
      log.close();
    }
  });

  it("leaves no body of a redacted or a pruned event in a file with many pages", () => {
    const log = openEventLog(path, parse, { synchronous: "OFF" });
    try {
      for (let at = 0; at < COUNT; at += 1) {
        log.append(note(at));
        if (at % 50 === 49) log.prune({ through: String(100_000 + at), types: [`t${String((at + 1) % 3)}`], limit: 5 });
      }
      log.checkpoint("TRUNCATE");
      expect(left()).toHaveLength(COUNT - 20);
      for (let at = 0; at < COUNT; at += 1) log.redact(note(at).id, { reason: "erase" });
      log.checkpoint("TRUNCATE");
      expect(left()).toEqual([]);
    } finally {
      log.close();
    }
  });

  it("leaves no body after the erase of a file that a connection wrote with secure_delete off", () => {
    const log = openEventLog(path, parse, { synchronous: "OFF" });
    const old = new DatabaseSync(path);
    try {
      old.exec("PRAGMA secure_delete = OFF; PRAGMA synchronous = OFF");
      const insert = old.prepare("INSERT INTO events (id, at, type, body) VALUES (?, ?, ?, ?)");
      for (let at = 0; at < COUNT; at += 1) insert.run(note(at).id, note(at).at, note(at).type, JSON.stringify(note(at)));
      old.close();
      for (let at = 0; at < COUNT; at += 1) log.redact(note(at).id, { reason: "erase" });
      log.checkpoint("TRUNCATE");
      // The redaction alone cannot find the copies that the moves of the rows left
      expect(left().length).toBeGreaterThan(0);
      const before = log.redactions();
      expect(log.eraseFreeSpace()).toEqual({ busy: false, log: 0, checkpointed: 0 });
      expect(left()).toEqual([]);
      expect(log.redactions()).toEqual(before);
      expect(log.head()).toBe(COUNT);
    } finally {
      log.close();
    }
  });
});

describe("the snapshot of a fold after a redaction", () => {
  it("keeps the data of an event before the mark until the clear and the erase", () => {
    const log = openEventLog(":memory:", parse);
    const snapshot = openFoldSnapshot(path, { synchronous: "OFF" });
    const key = { version: 1, key: "k" };
    try {
      for (let at = 0; at < COUNT; at += 1) log.append(note(at));
      const mark = { seq: COUNT, id: note(COUNT - 1).id };
      snapshot.write(key, mark, Array.from({ length: COUNT }, (_, at) => ({ part: "note", value: note(at).text })));
      log.redact(note(0).id, { reason: "erase" });
      // The fault that the README tells: the event of the mark is the same, so the read gives the old state
      expect(snapshot.read(key, log, (_, rows) => [...rows][0]?.value)).toBe(note(0).text);
      snapshot.clear();
      expect(snapshot.read(key, log, () => 1)).toBeUndefined();
      snapshot.eraseFreeSpace();
      expect(left()).toEqual([]);
    } finally {
      snapshot.close();
      log.close();
    }
  });
});

describe("eraseFreeSpace", () => {
  it("throws in a transaction, and the transaction continues", () => {
    const db = openDatabase(":memory:");
    db.exec("CREATE TABLE t (x)");
    transaction(db, () => {
      expect(() => eraseFreeSpace(db)).toThrow("cannot run in a transaction");
      db.exec("INSERT INTO t VALUES (1)");
    });
    expect(db.prepare("SELECT count(*) AS n FROM t").get()).toEqual({ n: 1 });
    db.close();
  });

  it("tells that a reader holds the WAL file", () => {
    const db = openDatabase(path, { busyTimeoutMs: 0 });
    const reader = openDatabase(path);
    db.exec("CREATE TABLE t (x); INSERT INTO t VALUES (1)");
    reader.exec("BEGIN");
    reader.prepare("SELECT x FROM t").all();
    expect(eraseFreeSpace(db).busy).toBe(true);
    reader.exec("COMMIT");
    expect(eraseFreeSpace(db).busy).toBe(false);
    reader.close();
    db.close();
  });

  it("gives a log record with the name erase and no table", async () => {
    const capture = captureTelemetry();
    const db = openDatabase(":memory:", { trace: sqliteTrace({ tracer: capture.tracerProvider.getTracer("test"), loggerProvider: capture.loggerProvider }) });
    eventLog(db, { parse });
    eraseFreeSpace(db);
    db.close();
    const [record] = (await capture.logRecords()).filter((one) => one.body === "erase");
    expect(record?.attributes).toMatchObject({ "db.operation.name": "erase", "sqlite.erase.busy": false });
    expect(record?.attributes).not.toHaveProperty("db.collection.name");
  });

  it("gives a span erase in the active span, and a duration for a result and for an error", async () => {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    const capture = captureTelemetry();
    const tracer = capture.tracerProvider.getTracer("test");
    const db = openDatabase(path, { trace: sqliteTrace({ tracer, loggerProvider: capture.loggerProvider, meterProvider: capture.meterProvider }) });
    eventLog(db, { parse });
    const parent = tracer.startSpan("request");
    try {
      context.with(trace.setSpan(context.active(), parent), () => {
        eraseFreeSpace(db);
        // A read that is open on the connection stops the VACUUM
        const rows = db.prepare("SELECT value FROM json_each('[1,2]')").iterate();
        rows.next();
        expect(() => eraseFreeSpace(db)).toThrow("VACUUM");
        rows.return?.();
      });
    } finally {
      parent.end();
      db.close();
      context.disable();
    }
    const spans = (await capture.spans()).filter(({ name }) => name === "erase");
    expect(spans.map(({ kind, status }) => [kind, status.code])).toEqual([[SpanKind.INTERNAL, SpanStatusCode.UNSET], [SpanKind.INTERNAL, SpanStatusCode.ERROR]]);
    expect(spans[0]?.parentSpanContext?.spanId).toBe(parent.spanContext().spanId);
    expect(spans[0]?.attributes).toEqual({ "db.system.name": "sqlite", "db.operation.name": "erase", "sqlite.erase.busy": false });
    const points = (await capture.metricPoints()).filter(({ name }) => name === OPERATION_DURATION);
    expect(points.map(({ attributes, value }) => [attributes["db.operation.name"], attributes["error.type"], (value as { count: number }).count])).toEqual([["erase", undefined, 1], ["erase", expect.any(String), 1]]);
  });
});
