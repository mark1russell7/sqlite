// The spans of the entry `/otel`. Each test is a probe of one class of bug: a statement span that does not join the
// active span, an attribute that holds a literal or a bound value, a fault with no kind, or a span with no parent.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StatementSync } from "node:sqlite";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { context, SpanKind, SpanStatusCode, trace, type Tracer } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "./database.ts";
import { sqliteTrace, STATEMENT_DURATION } from "./otel.ts";
import { transaction } from "./transaction.ts";

const capture = captureTelemetry();
const tracer = capture.tracerProvider.getTracer("test");
const SECRET = "Zq-secret-7731";

let folder: string;

beforeEach(async () => {
  // what a program registers, for example with startNodeTelemetry() of @mark1russell7/otel-ts/node
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  folder = mkdtempSync(join(tmpdir(), "sqlite-otel-"));
  await capture.reset();
});

afterEach(() => {
  context.disable();
  rmSync(folder, { recursive: true, force: true });
});

const parentOf = (span: ReadableSpan | undefined): string | undefined => span?.parentSpanContext?.spanId;
const byName = (spans: readonly ReadableSpan[], name: string): ReadableSpan[] => spans.filter((span) => span.name === name);

describe("sqliteTrace", () => {
  it("gives a CLIENT span with the database attributes to each statement in an active span, as its child", async () => {
    const db = openDatabase(":memory:", { trace: sqliteTrace({ tracer }) });
    db.exec("CREATE TABLE events (id INTEGER PRIMARY KEY, body TEXT)");
    tracer.startActiveSpan("request", (request) => {
      db.prepare("INSERT INTO events (body) VALUES (?)").run(SECRET);
      db.prepare("SELECT body FROM events WHERE body = ?").get(SECRET);
      request.end();
    });
    const spans = await capture.spans();
    const [request] = byName(spans, "request");
    const [insert] = byName(spans, "INSERT events");
    const [select] = byName(spans, "SELECT events");
    expect(insert?.kind).toBe(SpanKind.CLIENT);
    expect(parentOf(insert)).toBe(request?.spanContext().spanId);
    expect(parentOf(select)).toBe(request?.spanContext().spanId);
    expect(insert?.attributes).toEqual({
      "db.system.name": "sqlite",
      "db.operation.name": "INSERT",
      "db.collection.name": "events",
      "db.query.summary": "INSERT events",
    });
    expect(select?.status.code).toBe(SpanStatusCode.UNSET);
    // the statement before the request had no active span, so it has no span
    expect(byName(spans, "CREATE TABLE events")).toEqual([]);
    db.close();
  });

  it("holds no literal of the text and no bound value in a span", async () => {
    const db = openDatabase(":memory:", { trace: sqliteTrace({ tracer }) });
    db.exec("CREATE TABLE t (a TEXT, n INTEGER)");
    tracer.startActiveSpan("request", (request) => {
      db.exec(`INSERT INTO t VALUES ('${SECRET}', 4242)`);
      db.prepare(`SELECT * FROM t WHERE a = '${SECRET}' OR a = ?`).all(SECRET);
      expect(() => db.exec(`SELECT '${SECRET}' FROM missing`)).toThrow();
      request.end();
    });
    const spans = await capture.spans();
    expect(spans.length).toBe(4);
    const text = JSON.stringify(spans.map((span) => ({ name: span.name, attributes: span.attributes, status: span.status, events: span.events })));
    expect(text).not.toContain("secret");
    expect(text).not.toContain("4242");
  });

  it("gives a transaction a CLIENT span with its statements as children", async () => {
    const db = openDatabase(":memory:", { trace: sqliteTrace({ tracer }) });
    db.exec("CREATE TABLE t (x)");
    tracer.startActiveSpan("job", (job) => {
      transaction(db, () => db.prepare("INSERT INTO t VALUES (1)").run(), { commit: false });
      job.end();
    });
    const spans = await capture.spans();
    const [job] = byName(spans, "job");
    const [write] = byName(spans, "write transaction");
    expect(parentOf(write)).toBe(job?.spanContext().spanId);
    expect(write?.attributes).toEqual({
      "db.system.name": "sqlite",
      "db.operation.name": "BEGIN IMMEDIATE",
      "sqlite.transaction.kind": "write",
      "sqlite.transaction.commit": false,
    });
    const children = spans.filter((span) => parentOf(span) === write?.spanContext().spanId).map((span) => span.name);
    expect(children).toEqual(["BEGIN IMMEDIATE", "INSERT t", "ROLLBACK"]);
  });

  it("sets ERROR with the kind of the fault for a busy file and for a constraint, with no message of SQLite", async () => {
    const file = join(folder, "busy.db");
    const holder = openDatabase(file);
    holder.exec("CREATE TABLE t (id PRIMARY KEY)");
    holder.exec("BEGIN IMMEDIATE");
    const db = openDatabase(file, { trace: sqliteTrace({ tracer }) });
    tracer.startActiveSpan("request", (request) => {
      expect(() => transaction(db, () => db.prepare("INSERT INTO t VALUES (1)").run())).toThrow(/locked|busy/i);
      request.end();
    });
    holder.exec("ROLLBACK");
    tracer.startActiveSpan("again", (again) => {
      db.prepare("INSERT INTO t VALUES (1)").run();
      expect(() => db.prepare("INSERT INTO t VALUES (1)").run()).toThrow(/UNIQUE/);
      again.end();
    });
    const spans = await capture.spans();
    const [begin] = byName(spans, "BEGIN IMMEDIATE");
    expect(begin?.status).toEqual({ code: SpanStatusCode.ERROR, message: "SQLite fault busy" });
    expect(begin?.attributes).toMatchObject({ "error.type": "busy", "db.response.status_code": "5", "sqlite.fault.action": "retry" });
    const [write] = byName(spans, "write transaction");
    expect(write?.attributes["error.type"]).toBe("busy");
    const failed = byName(spans, "INSERT t").find((span) => span.status.code === SpanStatusCode.ERROR);
    expect(failed?.attributes).toMatchObject({ "error.type": "constraint", "db.response.status_code": "1555" });
    expect(failed?.events).toEqual([]);
    db.close();
    holder.close();
  });

  it("gives the name of the database as db.namespace to each statement and transaction span, and refuses an empty name", async () => {
    const db = openDatabase(":memory:", { trace: sqliteTrace({ tracer, namespace: "store" }) });
    db.exec("CREATE TABLE t (x)");
    tracer.startActiveSpan("job", (job) => {
      transaction(db, () => db.prepare("INSERT INTO t VALUES (?)").run(1));
      job.end();
    });
    const spans = (await capture.spans()).filter((span) => span.name !== "job");
    expect(spans.map((span) => span.name)).toEqual(["BEGIN IMMEDIATE", "INSERT t", "COMMIT", "write transaction"]);
    for (const span of spans) expect(span.attributes["db.namespace"]).toBe("store");
    expect(() => sqliteTrace({ namespace: "" })).toThrow(RangeError);
    db.close();
  });

  it("asks for the active context one time for each statement, and gives it to the span as its parent", async () => {
    const manager = new AsyncLocalStorageContextManager().enable();
    const active = vi.spyOn(manager, "active");
    context.disable();
    context.setGlobalContextManager(manager);
    // the count stops at the start of the span: the exporter of the test asks for the context at the end of a span
    let asked = 0;
    const counted: Tracer = {
      startSpan(name, options, parent) {
        const span = tracer.startSpan(name, options, parent);
        asked = active.mock.calls.length;
        return span;
      },
      startActiveSpan: tracer.startActiveSpan.bind(tracer),
    };
    const db = openDatabase(":memory:", { trace: sqliteTrace({ tracer: counted }) });
    const select = db.prepare("SELECT 1 AS one");
    tracer.startActiveSpan("request", (request) => {
      active.mockClear();
      select.get();
      request.end();
    });
    db.close();
    const spans = await capture.spans();
    expect(parentOf(byName(spans, "SELECT")[0])).toBe(byName(spans, "request")[0]?.spanContext().spanId);
    expect(asked).toBe(1);
  });

  it("adds the time of each statement and each transaction to the histogram with durations, also with no active span", async () => {
    const db = openDatabase(":memory:", { trace: sqliteTrace({ tracer, namespace: "store", durations: true, meterProvider: capture.meterProvider }) });
    db.exec("CREATE TABLE t (x INTEGER PRIMARY KEY)");
    transaction(db, () => db.prepare("INSERT INTO t VALUES (1)").run());
    expect(() => db.prepare("INSERT INTO t VALUES (1)").run()).toThrow("UNIQUE");
    expect([...db.prepare("SELECT x FROM t").iterate()]).toHaveLength(1);
    db.close();
    expect(await capture.spans()).toEqual([]);
    const points = (await capture.metricPoints()).filter(({ name }) => name === STATEMENT_DURATION);
    const seen = points.map(({ attributes, value }) => [attributes["db.operation.name"], attributes["db.collection.name"], attributes["error.type"], attributes["sqlite.transaction.kind"], (value as { count: number }).count]);
    expect(seen).toEqual(
      expect.arrayContaining([
        ["CREATE TABLE", "t", undefined, undefined, 1],
        // The transaction and its BEGIN statement are two series
        ["BEGIN IMMEDIATE", undefined, undefined, "write", 1],
        ["BEGIN IMMEDIATE", undefined, undefined, undefined, 1],
        ["INSERT", "t", undefined, undefined, 1],
        ["INSERT", "t", "constraint", undefined, 1],
        ["SELECT", "t", undefined, undefined, 1],
      ]),
    );
    expect(points.every(({ attributes }) => attributes["db.namespace"] === "store")).toBe(true);
  });

  it("makes no histogram with no durations option", async () => {
    const db = openDatabase(":memory:", { trace: sqliteTrace({ tracer, meterProvider: capture.meterProvider }) });
    db.exec("CREATE TABLE t (x)");
    db.close();
    expect((await capture.metricPoints()).filter(({ name }) => name === STATEMENT_DURATION)).toEqual([]);
  });

  it("makes no span with no SDK, and the statements still give their rows", () => {
    const db = openDatabase(":memory:", { trace: sqliteTrace() });
    db.exec("CREATE TABLE t (x); INSERT INTO t VALUES (1)");
    expect(transaction(db, () => db.prepare("SELECT x FROM t").all())).toEqual([{ x: 1 }]);
    db.close();
  });
});

describe("sqliteTrace on the global tracer provider", () => {
  it("keeps the methods of the driver on a statement when no SDK is registered, so a run of it has no cost", async () => {
    trace.disable();
    const db = openDatabase(":memory:", { trace: sqliteTrace() });
    db.exec("CREATE TABLE t (x); INSERT INTO t VALUES (1)");
    const statement = db.prepare("SELECT x FROM t");
    for (const name of ["run", "get", "all", "iterate"] as const) {
      expect(Object.hasOwn(statement, name)).toBe(false);
      expect(statement[name]).toBe(StatementSync.prototype[name]);
    }
    tracer.startActiveSpan("request", (request) => {
      expect(statement.all()).toEqual([{ x: 1 }]);
      request.end();
    });
    expect(byName(await capture.spans(), "SELECT t")).toEqual([]);
    db.close();
  });

  it("gives spans to a statement prepared after an SDK is registered, and none to a statement prepared before", async () => {
    trace.disable();
    const db = openDatabase(":memory:", { trace: sqliteTrace() });
    db.exec("CREATE TABLE t (x); INSERT INTO t VALUES (1)");
    const early = db.prepare("SELECT x FROM t");
    const unregister = capture.register();
    try {
      const late = db.prepare("SELECT x AS y FROM t");
      tracer.startActiveSpan("request", (request) => {
        early.get();
        late.get();
        request.end();
      });
    } finally {
      unregister();
    }
    const spans = await capture.spans();
    const [request] = byName(spans, "request");
    const selects = byName(spans, "SELECT t");
    expect(selects).toHaveLength(1);
    expect(parentOf(selects[0])).toBe(request?.spanContext().spanId);
    db.close();
  });
});

describe("the peer range of otel-ts", () => {
  it("accepts each version from 0.16.9 to 0.21", () => {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { peerDependencies: Record<string, string> };
    // An update of the versions can narrow the range to one minor version. Then a program with another one gets an unmet peer.
    expect(manifest.peerDependencies["@mark1russell7/otel-ts"]).toBe(">=0.16.9 <0.22.0");
  });
});
