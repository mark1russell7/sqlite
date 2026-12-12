// The propagation gate of rigor-testkit: one context id goes from a caller into the spans of the statements and the
// transactions of a connection, and from there into the work of each transaction: its span, its log records and its
// metrics. The SDK is the one of otel-ts, as in a program. Thus a release cannot drop the context of the caller.

import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { contextValue, defineContextKeys, withContext, withInternalCall } from "@mark1russell7/otel-ts/context";
import { startNodeTelemetry } from "@mark1russell7/otel-ts/node";
import { captureTelemetry } from "@mark1russell7/rigor-testkit/otel";
import { formatPropagationReport, localTransport, propagationGate, type PropagationTransport } from "@mark1russell7/rigor-testkit/propagation";
import { trace } from "@opentelemetry/api";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openDatabase } from "./database.ts";
import { sqliteTrace } from "./otel.ts";
import { readTransaction, transaction } from "./transaction.ts";

const KEY = "request.id";

/** The capture of rigor-testkit. The SDK of otel-ts exports to it, as in a program. */
const capture = captureTelemetry({ sdk: "external" });

let telemetry: ReturnType<typeof startNodeTelemetry> | undefined;
let folder: string;
let db: DatabaseSync;

beforeAll(() => {
  defineContextKeys({ [KEY]: { cardinality: "high", propagate: "internal" } });
  telemetry = startNodeTelemetry({ enabled: true, stopOnSignals: false, env: {}, traceExporter: capture.spanExporter, logExporter: capture.logExporter, metricReaders: [capture.metricReader] });
  folder = mkdtempSync(join(tmpdir(), "sqlite-gate-"));
  db = openDatabase(join(folder, "gate.db"), { trace: sqliteTrace() });
  db.exec("CREATE TABLE gate (id INTEGER PRIMARY KEY, body TEXT)");
});

afterAll(async () => {
  db.close();
  await telemetry?.shutdown();
  rmSync(folder, { recursive: true, force: true });
});

/** The kind of transaction of each transport, the transaction function and the statement in it */
const KINDS = {
  write: { run: transaction, statement: "INSERT gate", work: () => db.prepare("INSERT INTO gate (body) VALUES (?)").run("gate") },
  read: { run: readTransaction, statement: "SELECT gate", work: () => db.prepare("SELECT body FROM gate").all() },
} as const;

/**
 * This function gives each fault of the spans of the connection in one call: the transaction span and the statement
 * span must be there, and each span of the connection must be in the trace of the caller with the value of `KEY`.
 */
function spanFaults(spans: readonly ReadableSpan[], kind: keyof typeof KINDS, traceId: string | undefined, value: string | undefined): string[] {
  if (traceId === undefined || value === undefined) return ["the caller has no active span or no value of the key"];
  const own = spans.filter((span) => span.attributes["db.system.name"] === "sqlite");
  const faults: string[] = [];
  if (!own.some((span) => span.attributes["sqlite.transaction.kind"] === kind)) faults.push(`no span of the ${kind} transaction was recorded`);
  if (!own.some((span) => span.name === KINDS[kind].statement)) faults.push(`no span of the statement ${KINDS[kind].statement} was recorded`);
  for (const span of own) {
    if (span.spanContext().traceId !== traceId) faults.push(`the span ${span.name} is not in the trace of the caller`);
    if (span.attributes[KEY] !== value) faults.push(`the span ${span.name} has no attribute ${KEY}=${value}`);
  }
  return faults;
}

/**
 * The transport `sqlite-<kind>`: one transaction on a connection with the trace of the entry `/otel`, with one statement.
 * The work of the transaction starts the handler, so the handler runs in the context that the transaction gives to its
 * work. The work of a transaction is synchronous, so the call waits for the handler after the commit.
 */
const sqliteTransport = (kind: keyof typeof KINDS): PropagationTransport => ({
  name: `sqlite-${kind}`,
  call: async (handler) => {
    const traceId = trace.getActiveSpan()?.spanContext().traceId;
    const value = contextValue(KEY);
    let started: Promise<void> | undefined;
    KINDS[kind].run(db, () => {
      KINDS[kind].work();
      started = handler();
    });
    await started;
    const faults = spanFaults(await capture.spans(), kind, traceId, value);
    if (faults.length > 0) throw new Error(faults.join("; "));
  },
});

describe("the propagation gate", () => {
  it("takes the context id of the caller into the spans of each statement and transaction, and into the span, log records and metrics of the work", async () => {
    const report = await propagationGate({
      key: KEY,
      transports: [localTransport(withInternalCall), sqliteTransport("write"), sqliteTransport("read")],
      capture,
      withValue: (key, value, fn) => withContext({ [key]: value }, fn),
      readValue: (key) => contextValue(key),
    });
    const text = formatPropagationReport(report);
    // In CI, the report goes to the summary of the job
    if (process.env["GITHUB_STEP_SUMMARY"]) appendFileSync(process.env["GITHUB_STEP_SUMMARY"], `${text}\n\n`);
    expect(text).not.toMatch(/\| fail \|/);
    expect(report.lines.map((line) => [line.transport, line.verdict, line.faults])).toEqual([
      ["local", "pass", []],
      ["sqlite-write", "pass", []],
      ["sqlite-read", "pass", []],
    ]);
    expect(report.ok).toBe(true);
  });
});
