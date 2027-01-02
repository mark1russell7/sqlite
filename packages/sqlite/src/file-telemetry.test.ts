// The telemetry of the work on one database file. Each test is a probe of one class of bug: a recovery that no signal tells,
// a check with no outcome, an error with no type, or a path in the telemetry.
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { context, SpanStatusCode } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkIntegrityInBackground } from "./background-check.ts";
import { openCheckedEventLog, openCheckedEventLogWith } from "./checked-log.ts";
import { openDatabase } from "./database.ts";
import type { LogRecord } from "./event-log.ts";
import { openEventLog } from "./event-log-file.ts";
import { FILE_OPERATION_DURATION, fileTelemetry } from "./otel.ts";
import { checkIntegrity, openOrQuarantine, quarantine, snapshot } from "./recovery.ts";

const capture = captureTelemetry();
const tracer = capture.tracerProvider.getTracer("test");
const telemetry = fileTelemetry({ tracer, meterProvider: capture.meterProvider, loggerProvider: capture.loggerProvider });
const parse = (value: unknown): LogRecord => value as LogRecord;
let folder: string;
let file: string;

beforeEach(async () => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  await capture.reset();
  folder = mkdtempSync(join(tmpdir(), "sqlite-secret-file-"));
  file = join(folder, "secret.db");
});
afterEach(() => {
  context.disable();
  rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
});

/** This function gives the points of the histogram as their operation, outcome, error type and count. */
async function points(): Promise<unknown[][]> {
  return (await capture.metricPoints())
    .filter(({ name }) => name === FILE_OPERATION_DURATION)
    .map(({ attributes, value }) => [attributes["db.operation.name"], attributes["sqlite.file.outcome"], attributes["error.type"], (value as { count: number }).count]);
}

/** This function examines that no signal has a part of the path. */
async function expectNoPath(): Promise<void> {
  const spans = (await capture.spans()).map((span) => [span.name, span.attributes, span.status, span.events]);
  const records = (await capture.logRecords()).map((record) => [record.body, record.attributes]);
  expect(JSON.stringify([spans, records, await points()])).not.toContain("secret");
}

describe("fileTelemetry", () => {
  it("gives a recovery an ERROR log record, a span with its salvage as a child, and a duration by outcome", async () => {
    writeFileSync(file, "This is not a database. ".repeat(500));
    const result = openCheckedEventLog(file, parse, { telemetry });
    expect(result.kind).toBe("recovered");
    result.log.close();
    const spans = await capture.spans();
    const recovery = spans.find((span) => span.name === "file recovery");
    expect(recovery?.status.code).toBe(SpanStatusCode.ERROR);
    expect(recovery?.attributes).toMatchObject({ "error.type": "not-a-database", "sqlite.salvage.kept": 0 });
    expect(spans.find((span) => span.name === "file salvage")?.parentSpanContext?.spanId).toBe(recovery?.spanContext().spanId);
    expect(await points()).toContainEqual(["recovery", "lost", "not-a-database", 1]);
    const record = (await capture.logRecords()).find((one) => String(one.body).includes("file recovery"));
    expect(record?.severityText).toBe("ERROR");
    expect(record?.spanContext?.spanId).toBe(recovery?.spanContext().spanId);
    await expectNoPath();
  });

  it("gives a recovery that the next open completes, and the move of an orphan journal, their own signals", async () => {
    writeFileSync(`${file}-wal`, "orphan");
    const stop = (step: string): void => {
      if (step === "recorded") throw new Error("stop secret");
    };
    expect(() => openCheckedEventLogWith(file, parse, { telemetry }, stop)).toThrow("stop");
    openCheckedEventLog(file, parse, { telemetry }).log.close();
    expect(await points()).toEqual(expect.arrayContaining([["recovery", undefined, "Error", 1], ["recovery", "orphan-journal", "orphan-journal", 1]]));
    await expectNoPath();
  });

  it("gives no recovery signal to a good file, and an INFO record to its check", async () => {
    openEventLog(file, parse).close();
    openCheckedEventLog(file, parse, { telemetry }).log.close();
    expect(await points()).toEqual([["check", "passed", undefined, 1]]);
    expect((await capture.logRecords()).map((record) => record.severityText)).toEqual(["INFO"]);
  });

  it("gives a check, a check in the background, a snapshot and a quarantine their outcome", async () => {
    const db = openDatabase(file);
    db.exec("CREATE TABLE secret_rows (x)");
    checkIntegrity(db, { telemetry });
    snapshot(db, join(folder, "copy.db"), { telemetry });
    db.close();
    await tracer.startActiveSpan("caller", async (span) => {
      await checkIntegrityInBackground(file, { telemetry });
      span.end();
    });
    writeFileSync(file, "This is not a database. ".repeat(500));
    await checkIntegrityInBackground(file, { telemetry });
    await expect(checkIntegrityInBackground(join(folder, "missing.db"), { telemetry })).rejects.toThrow();
    expect(openOrQuarantine(file, (path) => openEventLog(path, parse), { telemetry }).quarantined).toBeDefined();
    expect(() => quarantine(join(folder, "missing.db"), { telemetry })).toThrow("There is no database file");
    expect(await points()).toEqual(
      expect.arrayContaining([
        ["check", "passed", undefined, 2],
        ["check", "broken", "corrupt", 1],
        ["check", undefined, "cannot-open", 1],
        ["snapshot", "written", undefined, 1],
        ["quarantine", "moved", undefined, 1],
        ["quarantine", undefined, "Error", 1],
      ]),
    );
    const spans = await capture.spans();
    const caller = spans.find((span) => span.name === "caller");
    expect(spans.some((span) => span.name === "file check" && span.parentSpanContext?.spanId === caller?.spanContext().spanId)).toBe(true);
    await expectNoPath();
  });
});
