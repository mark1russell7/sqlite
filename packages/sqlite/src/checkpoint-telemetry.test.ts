// The telemetry of the requests to the worker of checkpoints. Each test is a probe of one class of bug: a request with no
// span, a span with no parent, a request with no duration metric, a log record out of the context of its span, an error
// with no status, a fault of a file that is not an error, work of the worker that is not in the trace, or a path in the
// telemetry.
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { context, metrics, SpanKind, SpanStatusCode, trace, type Meter } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setAutocheckpoint } from "./checkpoint.ts";
import { startCheckpointWorker, type CheckpointOutcome } from "./checkpoint-worker.ts";
import { openDatabase } from "./database.ts";
import { CHECKPOINT_REQUEST_DURATION, checkpointTelemetry } from "./otel.ts";

const capture = captureTelemetry();
const tracer = capture.tracerProvider.getTracer("test");
const folders: string[] = [];

beforeEach(async () => {
  // what a program registers, for example with startNodeTelemetry() of @mark1russell7/otel-ts/node
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  await capture.reset();
});

afterEach(() => {
  context.disable();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
});

const telemetry = (): ReturnType<typeof checkpointTelemetry> =>
  checkpointTelemetry({ tracer, meterProvider: capture.meterProvider, loggerProvider: capture.loggerProvider });

const byName = (spans: readonly ReadableSpan[], name: string): ReadableSpan[] => spans.filter((span) => span.name === name);

/** This function gives the points of the duration histogram: their attributes and their count of records. */
async function durations(): Promise<{ attributes: Record<string, unknown>; count: number }[]> {
  const { resourceMetrics } = await capture.metricReader.collect();
  const points: { attributes: Record<string, unknown>; count: number }[] = [];
  for (const scope of resourceMetrics.scopeMetrics) {
    for (const metric of scope.metrics) {
      if (metric.descriptor.name !== CHECKPOINT_REQUEST_DURATION) continue;
      expect(metric.descriptor.unit).toBe("s");
      for (const point of metric.dataPoints) {
        const { count, buckets } = point.value as { count: number; buckets: { boundaries: number[] } };
        // The default limits of the SDK put each time below 5 seconds into one bucket
        expect(buckets.boundaries.filter((limit) => limit < 1).length).toBeGreaterThan(4);
        points.push({ attributes: { ...point.attributes }, count });
      }
    }
  }
  return points;
}

describe("the metric and the spans of the telemetry of a request", () => {
  const copied = (busy: boolean): CheckpointOutcome => ({ kind: "copied", path: "/p/secret.db", file: "secret.db", ms: 1, at: Date.now(), busy, log: 9, checkpointed: busy ? 2 : 9 });

  it("records the metric when the program starts the SDK after the telemetry", async () => {
    const early = checkpointTelemetry();
    early.request("round").end([]);
    metrics.setGlobalMeterProvider(capture.meterProvider);
    try {
      early.request("round").end([]);
      expect(await durations()).toMatchObject([{ count: 1 }]);
    } finally {
      metrics.disable();
    }
  });

  it("records the metric in the context of the span, so an exemplar has the trace", async () => {
    const spans: (string | undefined)[] = [];
    const meter = { createHistogram: () => ({ record: () => void spans.push(trace.getActiveSpan()?.spanContext().spanId) }) } as unknown as Meter;
    checkpointTelemetry({ tracer, meterProvider: { getMeter: () => meter } }).request("round").end([]);
    const [round] = byName(await capture.spans(), "checkpoint round");
    expect(spans).toEqual([round?.spanContext().spanId]);
  });

  it("tells a copy that a different connection stopped before its end", async () => {
    telemetry().request("round").end([copied(true), copied(false)]);
    const spans = await capture.spans();
    expect(byName(spans, "checkpoint round")[0]?.attributes).toMatchObject({ "sqlite.checkpoint.copied": 2, "sqlite.checkpoint.partials": 1 });
    expect(byName(spans, "checkpoint round file").map((span) => span.attributes["sqlite.checkpoint.partial"])).toEqual([true, false]);
  });
});

describe("the telemetry of a request to the worker of checkpoints", () => {
  it("gives a log start an INTERNAL span in the span of the caller, a duration point and a log record in the span", async () => {
    const folder = mkdtempSync(join(tmpdir(), "sqlite-checkpoint-otel-"));
    folders.push(folder);
    const path = join(folder, "secret-name.sqlite");
    const db = openDatabase(path, { wal: true, synchronous: "NORMAL" });
    const worker = startCheckpointWorker({ files: [path], everyMs: 1_000_000, onNote: () => undefined, telemetry: telemetry() });
    try {
      setAutocheckpoint(db, 0);
      db.exec("CREATE TABLE rows (body TEXT)");
      db.exec("INSERT INTO rows VALUES ('x')");
      await worker.ready;
      await tracer.startActiveSpan("prune step", async (parent) => {
        await worker.startLog();
        parent.end();
      });
    } finally {
      await worker.stop();
      db.close();
    }
    const spans = await capture.spans();
    const [parent] = byName(spans, "prune step");
    const [request] = byName(spans, "checkpoint start-log");
    expect(request?.kind).toBe(SpanKind.INTERNAL);
    expect(request?.parentSpanContext?.spanId).toBe(parent?.spanContext().spanId);
    expect(request?.attributes).toEqual({
      "db.system.name": "sqlite",
      "db.operation.name": "start-log",
      "sqlite.checkpoint.files": 1,
      "sqlite.checkpoint.started": 1,
      "sqlite.checkpoint.held": 0,
      "sqlite.checkpoint.busy": 0,
      "sqlite.checkpoint.pending": 0,
      "sqlite.checkpoint.fault": 0,
    });
    // The work of the worker thread is a child of the request, at the time of that thread
    const [file, ...others] = byName(spans, "checkpoint start-log file");
    expect(others).toEqual([]);
    expect(file?.parentSpanContext?.spanId).toBe(request?.spanContext().spanId);
    expect(file?.spanContext().traceId).toBe(parent?.spanContext().traceId);
    expect(file?.attributes).toMatchObject({ "db.operation.name": "start-log", "sqlite.checkpoint.outcome": "started" });
    expect(file?.attributes["sqlite.checkpoint.log_pages"]).toBeGreaterThan(0);
    expect(file?.status.code).toBe(SpanStatusCode.UNSET);
    const seconds = (time: readonly [number, number] | undefined): number => (time === undefined ? Number.NaN : time[0] + time[1] / 1e9);
    // The clocks of the start have a step of 1 ms
    expect(seconds(file?.startTime)).toBeGreaterThanOrEqual(seconds(request?.startTime) - 0.002);
    expect(seconds(file?.endTime)).toBeLessThanOrEqual(seconds(request?.endTime) + 0.002);
    for (const span of spans) expect(JSON.stringify([span.name, span.attributes])).not.toContain("secret-name");
    expect(await durations()).toEqual([{ attributes: { "db.system.name": "sqlite", "db.operation.name": "start-log" }, count: 1 }]);
    const records = (await capture.logRecords()).filter((record) => record.body === "checkpoint start-log");
    expect(records).toHaveLength(1);
    expect(records[0]?.severityText).toBe("INFO");
    expect(records[0]?.spanContext?.spanId).toBe(request?.spanContext().spanId);
  });

  it("gives a request that failed the status ERROR, the error type on the metric and an ERROR log record", async () => {
    const worker = startCheckpointWorker({ files: [], everyMs: 1_000_000, onNote: () => undefined, telemetry: telemetry() });
    await worker.ready;
    await worker.stop();
    await expect(worker.round()).rejects.toThrow("ended");
    const [request] = byName(await capture.spans(), "checkpoint round");
    expect(request?.status.code).toBe(SpanStatusCode.ERROR);
    expect(request?.attributes).toMatchObject({ "error.type": "Error", "sqlite.checkpoint.files": 0, "sqlite.checkpoint.copied": 0 });
    expect(await durations()).toEqual([{ attributes: { "db.system.name": "sqlite", "db.operation.name": "round", "error.type": "Error" }, count: 1 }]);
    const records = (await capture.logRecords()).filter((record) => record.severityText === "ERROR");
    expect(records).toHaveLength(1);
    expect(records[0]?.spanContext?.spanId).toBe(request?.spanContext().spanId);
  });

  it("gives each pause a span with its wait, a duration point and a log record, also when the worker refuses it", async () => {
    const worker = startCheckpointWorker({ files: [], everyMs: 1_000_000, onNote: () => undefined, telemetry: telemetry() });
    try {
      await tracer.startActiveSpan("delete step", async (parent) => {
        await Promise.all([worker.pause(), worker.pause()]);
        parent.end();
      });
    } finally {
      await worker.stop();
    }
    await expect(worker.pause()).rejects.toThrow("ended");
    const spans = await capture.spans();
    const pauses = byName(spans, "checkpoint pause");
    const attributes = { "db.system.name": "sqlite", "db.operation.name": "pause" };
    expect(pauses).toHaveLength(3);
    for (const pause of pauses.slice(0, 2)) {
      expect(pause.attributes).toEqual(attributes);
      expect(pause.parentSpanContext?.spanId).toBe(byName(spans, "delete step")[0]?.spanContext().spanId);
    }
    expect(pauses[2]?.status.code).toBe(SpanStatusCode.ERROR);
    expect(await durations()).toEqual([
      { attributes, count: 2 },
      { attributes: { ...attributes, "error.type": "Error" }, count: 1 },
    ]);
    const records = await capture.logRecords();
    expect(records.map((record) => record.severityText)).toEqual(["INFO", "INFO", "ERROR"]);
    expect(records.map((record) => record.spanContext?.spanId)).toEqual(pauses.map((pause) => pause.spanContext().spanId));
  });

  it("gives a file that is not a database the kind of its fault, from the thread of the worker", async () => {
    const folder = mkdtempSync(join(tmpdir(), "sqlite-checkpoint-otel-"));
    folders.push(folder);
    const path = join(folder, "secret-name.sqlite");
    writeFileSync(path, "this text is not a database file".repeat(200));
    writeFileSync(`${path}-wal`, "x");
    const worker = startCheckpointWorker({ files: [path], everyMs: 1_000_000, onNote: () => undefined, telemetry: telemetry() });
    try {
      await worker.ready;
      const [outcome] = await worker.round();
      expect(outcome).toMatchObject({ kind: "fault", errcode: 26 });
    } finally {
      await worker.stop();
    }
    const spans = await capture.spans();
    for (const name of ["checkpoint round", "checkpoint round file"]) {
      const [span] = byName(spans, name);
      expect(span?.status.code).toBe(SpanStatusCode.ERROR);
      expect(span?.attributes).toMatchObject({ "error.type": "not-a-database", "db.response.status_code": "26" });
    }
  });

  it("gives an ERROR log record for an outcome with a fault, and a second end records nothing", async () => {
    const request = telemetry().request("start-log");
    const fault = { kind: "fault", path: "/data/a.sqlite", file: "a.sqlite", ms: 1, message: "cannot read /data/a.sqlite", errcode: 266 } as const;
    request.end([fault, { kind: "busy", path: "/data/b.sqlite", file: "b.sqlite", ms: 0 }]);
    request.end([]);
    const spans = byName(await capture.spans(), "checkpoint start-log");
    expect(spans).toHaveLength(1);
    expect(spans[0]?.attributes).toMatchObject({ "sqlite.checkpoint.fault": 1, "sqlite.checkpoint.busy": 1, "sqlite.checkpoint.files": 2 });
    expect(spans[0]?.attributes).toMatchObject({ "error.type": "io", "db.response.status_code": "266" });
    expect(spans[0]?.status.code).toBe(SpanStatusCode.ERROR);
    const records = await capture.logRecords();
    expect(records.map((record) => record.severityText)).toEqual(["ERROR"]);
    expect(records[0]?.attributes["exception.type"]).toBe("Error");
    expect(JSON.stringify([spans[0]?.attributes, spans[0]?.status, records[0]?.body, records[0]?.attributes])).not.toContain("/data");
    expect(await durations()).toEqual([{ attributes: { "db.system.name": "sqlite", "db.operation.name": "start-log", "error.type": "io" }, count: 1 }]);
  });
});
