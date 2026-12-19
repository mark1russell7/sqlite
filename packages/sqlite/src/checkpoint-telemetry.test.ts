// The telemetry of the requests to the worker of checkpoints. Each test is a probe of one class of bug: a request with no
// span, a span with no parent, a request with no duration metric, a log record out of the context of its span, an error
// with no status, or a path in the telemetry.
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { context, SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setAutocheckpoint } from "./checkpoint.ts";
import { startCheckpointWorker } from "./checkpoint-worker.ts";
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
      for (const point of metric.dataPoints) points.push({ attributes: { ...point.attributes }, count: (point.value as { count: number }).count });
    }
  }
  return points;
}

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
    expect(JSON.stringify(request?.attributes)).not.toContain("secret-name");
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

  it("gives a WARN log record for an outcome with a fault, and a second end records nothing", async () => {
    const request = telemetry().request("start-log");
    const fault = { kind: "fault", path: "/data/a.sqlite", file: "a.sqlite", ms: 1, message: "disk I/O error" } as const;
    request.end([fault, { kind: "busy", path: "/data/b.sqlite", file: "b.sqlite", ms: 0 }]);
    request.end([]);
    const spans = byName(await capture.spans(), "checkpoint start-log");
    expect(spans).toHaveLength(1);
    expect(spans[0]?.attributes).toMatchObject({ "sqlite.checkpoint.fault": 1, "sqlite.checkpoint.busy": 1, "sqlite.checkpoint.files": 2 });
    expect(JSON.stringify(spans[0]?.attributes)).not.toContain("/data");
    const records = await capture.logRecords();
    expect(records.map((record) => record.severityText)).toEqual(["WARN"]);
    expect((await durations())[0]?.count).toBe(1);
  });
});
