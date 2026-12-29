// The telemetry of the copy and the check of the databases of a folder. Each test is a probe of one class of bug: work with
// no span, a span with no parent, a database with no duration, a problem that is not an error, or a name in the telemetry.
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { context, SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "./database.ts";
import { checkDatabases, copyDatabases } from "./folder-copy.ts";
import type { FolderTelemetry } from "./folder-facts.ts";
import { copyFolder } from "./folder-files.ts";
import { FOLDER_DATABASE_DURATION, FOLDER_FILE_DURATION, folderTelemetry } from "./otel.ts";

const capture = captureTelemetry();
const tracer = capture.tracerProvider.getTracer("test");
const folders: string[] = [];

function folder(): string {
  const made = mkdtempSync(join(tmpdir(), "sqlite-secret-folder-"));
  folders.push(made);
  return made;
}

/** This function makes a folder with two databases. Each name holds the word secret. */
function source(): string {
  const from = folder();
  for (const [name, rows] of [["secret-a.db", 2], ["secret-b.db", 300]] as const) {
    const db = openDatabase(join(from, name));
    db.exec("CREATE TABLE secret_rows (body TEXT); CREATE TABLE secret_none (body TEXT)");
    const insert = db.prepare("INSERT INTO secret_rows VALUES (?)");
    for (let row = 0; row < rows; row++) insert.run("secret".repeat(40));
    db.close();
  }
  return from;
}

beforeEach(async () => {
  // what a program registers, for example with startNodeTelemetry() of @mark1russell7/otel-ts/node
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  await capture.reset();
});

afterEach(() => {
  context.disable();
  for (const made of folders.splice(0)) rmSync(made, { recursive: true, force: true, maxRetries: 5 });
});

const telemetry = (): FolderTelemetry => folderTelemetry({ tracer, meterProvider: capture.meterProvider, loggerProvider: capture.loggerProvider });

const byName = (spans: readonly ReadableSpan[], name: string): ReadableSpan[] => spans.filter((span) => span.name === name);

/** This function gives the points of a duration histogram: their attributes and their count of records. */
async function durations(name = FOLDER_DATABASE_DURATION): Promise<{ attributes: Record<string, unknown>; count: number }[]> {
  const { resourceMetrics } = await capture.metricReader.collect();
  const points: { attributes: Record<string, unknown>; count: number }[] = [];
  for (const { metrics } of resourceMetrics.scopeMetrics) {
    for (const metric of metrics) {
      if (metric.descriptor.name !== name) continue;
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

/** This function fails when a span or a log record holds a name or a text of the test data. */
async function expectNoNames(): Promise<void> {
  const spans = (await capture.spans()).map((span) => [span.name, span.attributes, span.status, span.events]);
  const records = (await capture.logRecords()).map((record) => [record.body, record.attributes]);
  // A stack of an error record holds the paths of the code, so the test reads the other attributes
  const text = JSON.stringify([spans, records], (key, value: unknown) => (key === "exception.stacktrace" ? undefined : value));
  expect(text).not.toContain("secret");
}

describe("the telemetry of a folder of databases", () => {
  it("gives a copy a span in the span of the caller, a child span and a duration for each database, and one log record", async () => {
    const from = source();
    const to = join(folder(), "copy");
    const facts = tracer.startActiveSpan("move of a store", (parent) => {
      const copied = copyDatabases(from, to, { telemetry: telemetry() });
      parent.end();
      return copied;
    });
    const base = { "db.system.name": "sqlite", "db.operation.name": "copy" };
    const spans = await capture.spans();
    const [copy, ...others] = byName(spans, "folder copy");
    expect(others).toEqual([]);
    expect(copy?.kind).toBe(SpanKind.INTERNAL);
    expect(copy?.parentSpanContext?.spanId).toBe(byName(spans, "move of a store")[0]?.spanContext().spanId);
    expect(copy?.status.code).toBe(SpanStatusCode.UNSET);
    const bytes = facts.reduce((sum, one) => sum + one.bytes, 0);
    expect(copy?.attributes).toEqual({ ...base, "sqlite.folder.files": 2, "sqlite.folder.bytes": bytes, "sqlite.folder.problems": 0 });
    const databases = byName(spans, "folder copy database");
    expect(databases.map((span) => span.parentSpanContext?.spanId)).toEqual([copy?.spanContext().spanId, copy?.spanContext().spanId]);
    expect(databases.map((span) => span.attributes)).toEqual([
      { ...base, "sqlite.database.bytes": facts[0]?.bytes, "sqlite.database.tables": 2, "sqlite.database.rows": 2 },
      { ...base, "sqlite.database.bytes": facts[1]?.bytes, "sqlite.database.tables": 2, "sqlite.database.rows": 300 },
    ]);
    expect(await durations()).toEqual([{ attributes: base, count: 2 }]);
    const records = await capture.logRecords();
    expect(records.map((record) => [record.severityText, record.body, record.spanContext?.spanId])).toEqual([["INFO", "folder copy", copy?.spanContext().spanId]]);
    expect(records[0]?.attributes).toMatchObject({ "sqlite.folder.files": 2, "sqlite.folder.problems": 0 });
    await expectNoNames();
  });

  it("gives a broken copy the status ERROR on its span and on the span of the folder, and an ERROR log record", async () => {
    const from = source();
    truncateSync(join(from, "secret-b.db"), 16_384);
    const facts = checkDatabases(from, { telemetry: telemetry() });
    expect(facts.map((one) => one.fault)).toEqual([null, "corrupt"]);
    const spans = await capture.spans();
    const [check] = byName(spans, "folder check");
    expect(check?.status).toEqual({ code: SpanStatusCode.ERROR, message: "corrupt" });
    expect(check?.attributes).toMatchObject({ "error.type": "corrupt", "sqlite.folder.files": 2, "sqlite.folder.problems": 1 });
    expect(byName(spans, "folder check database").map((span) => [span.status.code, span.attributes["error.type"]])).toEqual([
      [SpanStatusCode.UNSET, undefined],
      [SpanStatusCode.ERROR, "corrupt"],
    ]);
    const base = { "db.system.name": "sqlite", "db.operation.name": "check" };
    expect(await durations()).toEqual([
      { attributes: base, count: 1 },
      { attributes: { ...base, "error.type": "corrupt" }, count: 1 },
    ]);
    const records = await capture.logRecords();
    expect(records.map((record) => [record.severityText, record.spanContext?.spanId])).toEqual([["ERROR", check?.spanContext().spanId]]);
    expect(records[0]?.attributes).toMatchObject({ "error.type": "corrupt", "exception.type": "Error" });
    await expectNoNames();
  });

  it("gives the kind of the fault of a copy that throws, and the code of an error of the file system", async () => {
    const from = source();
    writeFileSync(join(from, "secret-c.db"), `SQLite format 3\0${"no page ".repeat(1000)}`);
    expect(() => copyDatabases(from, folder(), { telemetry: telemetry() })).toThrow(/secret-c\.db/);
    expect(() => checkDatabases(join(from, "secret-gone"), { telemetry: telemetry() })).toThrow(/ENOENT/);
    const spans = await capture.spans();
    expect(["folder copy", "folder check"].map((name) => byName(spans, name)[0]?.attributes["error.type"])).toEqual(["not-a-database", "ENOENT"]);
    expect(byName(spans, "folder copy database").map((span) => span.attributes["error.type"])).toEqual([undefined, undefined, "not-a-database"]);
    expect((await capture.logRecords()).map((record) => record.severityText)).toEqual(["ERROR", "ERROR"]);
    await expectNoNames();
  });

  it("gives each file of copyFolder a child span and a duration, and shows a file that fails", async () => {
    const from = source();
    writeFileSync(join(from, "secret-c.db"), `SQLite format 3\0${"no page ".repeat(1000)}`);
    writeFileSync(join(from, "secret-settings.json"), "{}\n");
    const { ok, files } = copyFolder(from, join(folder(), "copy"), { telemetry: telemetry() });
    expect(ok).toBe(false);
    const base = { "db.system.name": "sqlite", "db.operation.name": "copy" };
    const spans = await capture.spans();
    const [copy] = byName(spans, "folder copy");
    expect(copy?.status).toEqual({ code: SpanStatusCode.ERROR, message: "not-a-database" });
    const bytes = files.reduce((sum, one) => sum + one.bytes, 0);
    expect(copy?.attributes).toMatchObject({ "sqlite.folder.files": 4, "sqlite.folder.bytes": bytes, "sqlite.folder.problems": 1 });
    expect(byName(spans, "folder copy database").map((span) => span.attributes["error.type"])).toEqual([undefined, undefined, "not-a-database"]);
    const [file, ...others] = byName(spans, "folder copy file");
    expect(others).toEqual([]);
    expect(file?.parentSpanContext?.spanId).toBe(copy?.spanContext().spanId);
    expect(file?.attributes).toEqual({ ...base, "sqlite.file.bytes": 3 });
    expect(await durations(FOLDER_FILE_DURATION)).toEqual([{ attributes: base, count: 1 }]);
    expect((await capture.logRecords()).map((record) => record.severityText)).toEqual(["ERROR"]);
    await expectNoNames();
  });

  it("gives the code of the file system to a file that does not open", async () => {
    const from = folder();
    writeFileSync(join(from, "secret.txt"), "text");
    const real = telemetry();
    // The file goes away after the function has the list of files
    const gone: FolderTelemetry = {
      ...real,
      file: (operation, work) => {
        rmSync(join(from, "secret.txt"));
        return real.file?.(operation, work) ?? work();
      },
    };
    expect(copyFolder(from, join(folder(), "copy"), { telemetry: gone }).ok).toBe(false);
    const base = { "db.system.name": "sqlite", "db.operation.name": "copy" };
    const spans = await capture.spans();
    expect(["folder copy", "folder copy file"].map((name) => byName(spans, name)[0]?.attributes["error.type"])).toEqual(["ENOENT", "ENOENT"]);
    expect(await durations(FOLDER_FILE_DURATION)).toEqual([{ attributes: { ...base, "error.type": "ENOENT" }, count: 1 }]);
    await expectNoNames();
  });
});
