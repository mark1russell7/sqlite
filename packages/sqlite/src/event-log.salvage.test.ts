// The salvage of a log with prunes and redactions. Each test is a probe of one class of bug: a removed event that comes
// back after a salvage, a redacted event that comes back, an event that the salvage loses because of a low-water time, or
// a second salvage that changes the new log.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { context } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openCheckedEventLog } from "./checked-log.ts";
import type { EventLog, LogRecord } from "./event-log.ts";
import { openEventLog, type EventLogFile, type EventLogFileOptions } from "./event-log-file.ts";
import { sqliteTrace } from "./otel.ts";
import { salvageEventLog } from "./recovery.ts";

interface Note extends LogRecord {
  readonly text?: string;
}

const parse = (value: unknown): Note => value as Note;
const time = (second: number): string => `2026-12-01T00:00:${String(second).padStart(2, "0")}Z`;
const note = (id: string, second: number, type = "note", text = id): Note => ({ id, at: time(second), type, text });
const ids = (log: EventLog<Note>): string[] => [...log.read()].map((each) => each.id);
const SECRET = "Zq-secret-4410";

let folder: string;
let source: string;
let logs: EventLogFile<Note>[];

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "sqlite-salvage-"));
  source = join(folder, "source.db");
  logs = [];
});

afterEach(() => {
  for (const log of logs) log.close();
  rmSync(folder, { recursive: true, force: true });
});

function open(path = ":memory:", options: EventLogFileOptions<Note> = {}): EventLogFile<Note> {
  const log = openEventLog(path, parse, options);
  logs.push(log);
  return log;
}

/** This function writes a log to the source file, and closes it. */
function write(work: (log: EventLogFile<Note>) => void): void {
  const log = openEventLog(source, parse);
  try {
    work(log);
  } finally {
    log.close();
  }
}

/** This function writes garbage over the root page of a table of the source file. */
function breakTable(name: string): void {
  const db = new DatabaseSync(source);
  const { rootpage } = db.prepare("SELECT rootpage FROM sqlite_master WHERE name = ?").get(name) as { rootpage: number };
  const { page_size: size } = db.prepare("PRAGMA page_size").get() as { page_size: number };
  db.close();
  const bytes = readFileSync(source);
  bytes.fill(0xff, (rootpage - 1) * size, rootpage * size);
  writeFileSync(source, bytes);
}

const OLD = [note("a", 1, "x"), note("b", 2, "y", SECRET), note("c", 3, "x"), note("d", 4, "y"), note("e", 5, "x")];

/** This function writes the old events, prunes the type x through the second 3, and redacts the event b. */
function writeOld(): void {
  write((log) => {
    log.appendAll(OLD);
    log.prune({ through: time(3), types: ["x"], at: "P1" });
    log.redact("b", { reason: "request 17", at: "R1" });
  });
}

describe("the salvage of a pruned and redacted log", () => {
  it("refuses each old event that the broken log removed or redacted", () => {
    writeOld();
    const target = open();
    expect(salvageEventLog(source, target, { parse })).toEqual({ read: 2, added: 2, duplicate: 0, conflict: 0, refused: 0, lost: 0, redacted: 1, prunes: 1, lowWaters: 1, problems: [] });
    expect(target.appendAll(OLD)).toEqual([
      { kind: "pruned", lowWater: time(3) },
      { kind: "redacted", seq: 1 },
      { kind: "pruned", lowWater: time(3) },
      { kind: "duplicate", seq: 2 },
      { kind: "duplicate", seq: 3 },
    ]);
    expect(ids(target)).toEqual(["d", "e"]);
    expect(target.redactions()).toEqual([{ seq: 1, id: "b", type: "y", at: time(2), reason: "request 17", redactedAt: "R1" }]);
    expect(target.prunes()).toEqual([{ n: 1, at: "P1", types: ["x"], through: time(3), count: 2, first: 1, last: 3, head: 5, complete: true }]);
    expect(target.lowWater("x")).toBe(time(3));
    expect(target.lowWater("y")).toBeUndefined();
    // the next prune of the new log gets the next number
    expect(target.prune({ through: time(1), at: "P2" }).n).toBe(2);
  });

  it("keeps an event at or before the low-water time that the prune did not remove", () => {
    write((log) => {
      log.appendAll([note("a", 1), note("b", 2)]);
      expect(log.prune({ through: time(9), at: "P1" })).toMatchObject({ count: 1, complete: false });
      // the event c is late: its time is before the time of the event b at the head, but after the low-water time
      log.append(note("c", 2));
      expect(log.prune({ through: time(2), at: "P2" })).toMatchObject({ count: 1, complete: false });
    });
    const target = open();
    expect(salvageEventLog(source, target, { parse })).toMatchObject({ added: 1, refused: 0, prunes: 2 });
    expect(target.lowWater("note")).toBe(time(2));
    expect(ids(target)).toEqual(["c"]);
    expect(target.append(note("b", 2))).toEqual({ kind: "pruned", lowWater: time(2) });
  });

  it("changes nothing in a second salvage, and adds the facts of the broken log to a log in use", () => {
    writeOld();
    const target = open();
    // the new log has the body of the redacted event, an event that the broken log pruned, and a prune of its own
    target.appendAll([note("z", 0, "z"), note("b", 2, "y", SECRET)]);
    target.prune({ through: time(0), types: ["z"], at: "P0" });
    expect(salvageEventLog(source, target, { parse })).toMatchObject({ added: 2, prunes: 1, redacted: 1 });
    expect(target.redactions()).toMatchObject([{ id: "b", reason: "request 17" }]);
    expect(target.prunes().map(({ n, at }) => ({ n, at }))).toEqual([
      { n: 1, at: "P0" },
      { n: 2, at: "P1" },
    ]);
    const before = [ids(target), target.redactions(), target.prunes(), target.lowWater("x"), target.head()];
    expect(salvageEventLog(source, target, { parse })).toMatchObject({ added: 0, duplicate: 2, refused: 0, prunes: 0, redacted: 1 });
    expect([ids(target), target.redactions(), target.prunes(), target.lowWater("x"), target.head()]).toEqual(before);
  });

  it("counts an event that a prune of the new log covers", () => {
    write((log) => log.appendAll([note("a", 1), note("b", 8)]));
    const target = open();
    target.append(note("h", 5));
    target.prune({ through: time(4) });
    expect(salvageEventLog(source, target, { parse })).toMatchObject({ read: 2, added: 1, refused: 1 });
  });

  it("takes the low-water times of complete prunes from their records when the low-water times are not readable", () => {
    writeOld();
    breakTable("events_low_water");
    const target = open();
    const result = salvageEventLog(source, target, { parse });
    expect(result).toMatchObject({ added: 2, redacted: 1, prunes: 1, lowWaters: 0 });
    expect(result.problems).toEqual([expect.stringMatching(/^The read of the low-water times stopped after the row 0, so the new log can add a removed event again: /)]);
    expect(target.append(OLD[0] as Note)).toEqual({ kind: "pruned", lowWater: time(3) });
  });

  it("keeps the events and gives a problem when the prune records are not readable", () => {
    writeOld();
    breakTable("events_prunes");
    const target = open();
    const result = salvageEventLog(source, target, { parse });
    expect(result).toMatchObject({ added: 2, redacted: 1, prunes: 0, lowWaters: 1 });
    expect(result.problems).toEqual([expect.stringMatching(/^The read of the prune records stopped/)]);
    expect(target.append(OLD[0] as Note)).toMatchObject({ kind: "pruned" });
  });

  it("gives a problem for a row of the prune records that is not valid", () => {
    writeOld();
    const db = new DatabaseSync(source);
    db.exec("UPDATE events_prunes SET types = '['");
    db.close();
    const target = open();
    const result = salvageEventLog(source, target, { parse });
    expect(result.prunes).toBe(0);
    expect(result.problems).toEqual([expect.stringMatching(/^The row 1 of the prune records is not valid: /)]);
    expect(target.prunes()).toEqual([]);
  });

  it("gives a problem when the new log is a log of the caller with no restore", () => {
    writeOld();
    const { append, appendAll, count, counts, entries, get, head, lowWater, prune, prunes, read, recover, redact, redactions } = open();
    const own: EventLog<Note> = { append, appendAll, count, counts, entries, get, head, lowWater, prune, prunes, read, recover, redact, redactions };
    const result = salvageEventLog(source, own, { parse });
    expect(result).toMatchObject({ added: 2, redacted: 1, prunes: 0 });
    expect(result.problems).toEqual([expect.stringMatching(/^The new log has no restore/)]);
  });

  it("keeps the prunes and the redactions of a file that openCheckedEventLog recovers", () => {
    writeOld();
    breakTable("events_type");
    const result = openCheckedEventLog(source, parse);
    logs.push(result.log);
    expect(result).toMatchObject({ kind: "recovered", salvage: { kept: 2, lost: 0 } });
    expect(result.log.appendAll(OLD).map(({ kind }) => kind)).toEqual(["pruned", "redacted", "pruned", "duplicate", "duplicate"]);
  });

  it("gives each append the same result as the broken log, after each sequence of appends, prunes and redactions", async () => {
    const event = fc.integer({ min: 0, max: 15 }).map((n) => note(`e${String(n)}`, (n * 7) % 16, n % 3 === 0 ? "x" : "y"));
    const step = fc.oneof(
      { weight: 4, arbitrary: event.map((each) => ({ kind: "append" as const, each })) },
      { weight: 2, arbitrary: fc.record({ kind: fc.constant("prune" as const), through: fc.integer({ min: 0, max: 16 }), type: fc.constantFrom(undefined, "x", "y"), limit: fc.constantFrom(undefined, 1, 2) }) },
      { weight: 1, arbitrary: event.map(({ id }) => ({ kind: "redact" as const, id })) },
    );
    let round = 0;
    await fc.assert(
      fc.property(fc.array(step, { maxLength: 30 }), fc.array(event, { maxLength: 16 }), (steps, late) => {
        source = join(folder, `source-${String(round++)}.db`);
        const from = openEventLog(source, parse, { synchronous: "OFF" });
        const target = openEventLog(":memory:", parse);
        try {
          for (const each of steps) {
            if (each.kind === "append") from.append(each.each);
            else if (each.kind === "prune") from.prune({ through: time(each.through), types: each.type === undefined ? undefined : [each.type], limit: each.limit });
            else from.redact(each.id, { reason: "erase" });
          }
          expect(salvageEventLog(source, target, { parse })).toMatchObject({ lost: 0, refused: 0, problems: [] });
          expect(ids(target)).toEqual(ids(from));
          expect(target.redactions().map(({ id }) => id)).toEqual(from.redactions().map(({ id }) => id));
          expect(target.prunes()).toEqual(from.prunes());
          expect(salvageEventLog(source, target, { parse })).toMatchObject({ added: 0, prunes: 0 });
          expect(target.prunes()).toEqual(from.prunes());
          const kinds = (log: EventLog<Note>): string[] => log.appendAll(late).map((result) => (result.kind === "pruned" ? `pruned ${result.lowWater}` : result.kind));
          expect(kinds(target)).toEqual(kinds(from));
        } finally {
          from.close();
          target.close();
        }
      }),
      { numRuns: 60 },
    );
  });
});

describe("the telemetry of a restore", () => {
  it("gives one span and one log record with the counts, and no reason of a redaction", async () => {
    write((log) => {
      log.appendAll(OLD);
      log.prune({ through: time(3), types: ["x"] });
      log.redact("b", { reason: SECRET });
    });
    const capture = captureTelemetry();
    const tracer = capture.tracerProvider.getTracer("test");
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    try {
      const target = open(":memory:", { trace: sqliteTrace({ tracer, loggerProvider: capture.loggerProvider }) });
      tracer.startActiveSpan("request", (request) => {
        salvageEventLog(source, target, { parse });
        request.end();
      });
      const spans = await capture.spans();
      const restores = spans.filter(({ name }) => name === "restore events");
      const request = spans.find(({ name }) => name === "request");
      expect(restores).toHaveLength(1);
      expect(restores[0]?.parentSpanContext?.spanId).toBe(request?.spanContext().spanId);
      expect(restores[0]?.attributes).toMatchObject({ "db.operation.name": "restore", "sqlite.restore.prunes": 1, "sqlite.restore.low_waters": 1, "sqlite.restore.redactions": 1 });
      const records = (await capture.logRecords()).filter(({ body }) => body === "restore events");
      expect(records).toHaveLength(1);
      expect(records[0]?.spanContext?.spanId).toBe(restores[0]?.spanContext().spanId);
      expect(JSON.stringify([spans.map(({ name, attributes, events }) => ({ name, attributes, events })), records.map(({ attributes }) => attributes)])).not.toContain(SECRET);
    } finally {
      context.disable();
    }
  });
});
