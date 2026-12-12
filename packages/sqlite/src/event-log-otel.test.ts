// The telemetry of the prune and the redaction of a log. Each test is a probe of one class of bug: an operation with no
// span or no log record, a span with no parent, a log record out of the context of its span, an error with no status, or a
// body or a reason of a redaction in the telemetry.
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { context, SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "./database.ts";
import { eventLog, type EventLog, type LogRecord } from "./event-log.ts";
import { sqliteTrace } from "./otel.ts";
import { transaction } from "./transaction.ts";

interface Note extends LogRecord {
  readonly text: string;
}

const capture = captureTelemetry();
const tracer = capture.tracerProvider.getTracer("test");
const SECRET = "Zq-secret-7731";
const parse = (value: unknown): Note => value as Note;
const time = (second: number): string => `2026-12-01T00:00:0${String(second)}Z`;
const note = (id: string, second: number, text = id): Note => ({ id, at: time(second), type: "note", text });

let open: { db: ReturnType<typeof openDatabase>; log: EventLog<Note> } | undefined;

beforeEach(async () => {
  // what a program registers, for example with startNodeTelemetry() of @mark1russell7/otel-ts/node
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  await capture.reset();
});

afterEach(() => {
  open?.db.close();
  open = undefined;
  context.disable();
});

function traced(): EventLog<Note> {
  const db = openDatabase(":memory:", { trace: sqliteTrace({ tracer, namespace: "store", loggerProvider: capture.loggerProvider }) });
  const log = eventLog(db, { parse });
  open = { db, log };
  return log;
}

const parentOf = (span: ReadableSpan | undefined): string | undefined => span?.parentSpanContext?.spanId;
const byName = (spans: readonly ReadableSpan[], name: string): ReadableSpan[] => spans.filter((span) => span.name === name);

describe("the telemetry of a prune", () => {
  it("gives an INTERNAL span with the database attributes, its transaction as a child, and a log record in the span", async () => {
    const log = traced();
    log.appendAll([note("a", 1), note("b", 2)]);
    tracer.startActiveSpan("request", (request) => {
      log.prune({ through: time(9), at: "P1" });
      request.end();
    });
    const spans = await capture.spans();
    const [request] = byName(spans, "request");
    const [prune] = byName(spans, "prune events");
    expect(prune?.kind).toBe(SpanKind.INTERNAL);
    expect(parentOf(prune)).toBe(request?.spanContext().spanId);
    expect(prune?.attributes).toEqual({
      "db.system.name": "sqlite",
      "db.namespace": "store",
      "db.operation.name": "prune",
      "db.collection.name": "events",
      "sqlite.prune.count": 1,
      "sqlite.prune.complete": false,
      "sqlite.log.head": 2,
    });
    const [write] = byName(spans, "write transaction");
    expect(parentOf(write)).toBe(prune?.spanContext().spanId);
    const records = (await capture.logRecords()).filter((record) => record.body === "prune events");
    expect(records).toHaveLength(1);
    expect(records[0]?.severityText).toBe("INFO");
    expect(records[0]?.spanContext?.spanId).toBe(prune?.spanContext().spanId);
    expect(records[0]?.attributes).toMatchObject({ "db.operation.name": "prune", "db.collection.name": "events", "sqlite.prune.count": 1 });
  });

  it("gives a log record and no span to a prune with no active span", async () => {
    const log = traced();
    log.appendAll([note("a", 1), note("b", 2)]);
    log.prune({ through: time(9) });
    expect(byName(await capture.spans(), "prune events")).toEqual([]);
    const records = (await capture.logRecords()).filter((record) => record.body === "prune events");
    expect(records).toHaveLength(1);
    expect(records[0]?.attributes).toMatchObject({ "sqlite.prune.count": 1 });
  });

  it("sets the status ERROR and emits an ERROR log record in the span for a prune that fails", async () => {
    const log = traced();
    const db = open?.db;
    if (db === undefined) throw new Error("no connection");
    tracer.startActiveSpan("request", (request) => {
      // a call of the log in a transaction of the caller throws with the default `nested: "refuse"`
      transaction(db, () => {
        expect(() => log.prune({ through: time(9) })).toThrow();
      });
      request.end();
    });
    const spans = await capture.spans();
    const [prune] = byName(spans, "prune events");
    expect(prune?.status.code).toBe(SpanStatusCode.ERROR);
    const errors = (await capture.logRecords()).filter((record) => record.severityText === "ERROR");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.body).toBe("The operation prune events failed.");
    expect(errors[0]?.spanContext?.spanId).toBe(prune?.spanContext().spanId);
    // the log is not broken: the next prune works
    expect(log.prune({ through: time(9) }).count).toBe(0);
  });
});

describe("the telemetry of a redaction", () => {
  it("gives an INTERNAL span and a log record, with no body and no reason", async () => {
    const log = traced();
    log.appendAll([note("a", 1, SECRET), note("b", 2)]);
    tracer.startActiveSpan("request", (request) => {
      log.redact("a", { reason: SECRET, at: "R1" });
      log.redact("missing", { reason: SECRET });
      request.end();
    });
    const spans = await capture.spans();
    const [request] = byName(spans, "request");
    const redactions = byName(spans, "redact events");
    expect(redactions).toHaveLength(2);
    expect(parentOf(redactions[0])).toBe(request?.spanContext().spanId);
    expect(redactions[0]?.kind).toBe(SpanKind.INTERNAL);
    expect(redactions[0]?.attributes).toEqual({
      "db.system.name": "sqlite",
      "db.namespace": "store",
      "db.operation.name": "redact",
      "db.collection.name": "events",
      "sqlite.redaction.found": true,
      "sqlite.log.position": 1,
      "sqlite.redaction.at": "R1",
    });
    expect(redactions[1]?.attributes).toMatchObject({ "sqlite.redaction.found": false });
    const records = (await capture.logRecords()).filter((record) => record.body === "redact events");
    expect(records).toHaveLength(2);
    expect(records[0]?.spanContext?.spanId).toBe(redactions[0]?.spanContext().spanId);
    const text = JSON.stringify({
      spans: spans.map((span) => ({ name: span.name, attributes: span.attributes, status: span.status, events: span.events })),
      records: (await capture.logRecords()).map((record) => ({ body: record.body, attributes: record.attributes })),
    });
    expect(text).not.toContain("secret");
  });
});
