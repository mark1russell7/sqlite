/**
 * A paired child of the trace-cost gate (`trace-cost.ts`): `node bench/trace-cost-child.ts --case <case> --round <n>
 * --offset <n> --steps <n> [--flip | --from <level> --to <level>]`.
 *
 * The child writes a file of events. Then it opens three connections to the file, one for each source of a pair:
 *
 * - `base`: a connection with no trace.
 * - `candidate`: a connection with the trace of `sqliteTrace()`. The process has no SDK of OpenTelemetry, so the
 *   statement keeps the methods of the driver. This is the path that the gate holds: the cost of the trace with no SDK.
 * - `copy`: a second connection with no trace, for the A/A pair.
 *
 * `pairedChild` of rigor-bench takes the samples of the three sources in turn. Thus a slow period of the runner falls
 * on each source of a pair. Each sample is a burst of prepared reads on the same keys. With `--flip`, the trace of the
 * candidate waits a tenth of the time of a read at each statement. The flip shows one time that the gate blocks a cost.
 *
 * With `--from` and `--to`, the base and the candidate are two levels of `TRACE_LEVELS`, and the child registers an SDK of OpenTelemetry before the opens. The SDK is a context manager and a tracer
 * provider. The provider has a batch processor and an exporter that drops each span. Each sample is in an active span that records, so each
 * read of a level with a span makes a span. The copy has the level of the base.
 *
 * The last line on the standard output is `{ "candidate": PairedTime, "aa": PairedTime, "calls": n, "check": n }`.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { CHILD_SOURCES, pairedChild, type ChildSource } from "@mark1russell7/rigor-bench";
import { context, SpanKind, trace as otelTrace, type Attributes, type Context } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { BatchSpanProcessor, TracerProvider, type SpanExporter } from "@opentelemetry/sdk-trace";
import { mulberry32, seedOf } from "@mark1russell7/rigor-generators";
import { openDatabase } from "../src/database.ts";
import { sqliteTrace } from "../src/otel.ts";
import { transaction } from "../src/transaction.ts";
import type { SqlTrace } from "../src/trace.ts";
import { TRACE_CASES, TRACE_EVENTS, TRACE_LEVELS, TRACE_SAMPLE_MS, type TraceCase, type TraceLevel } from "./trace-cost-gate.ts";

const { values } = parseArgs({
  options: {
    case: { type: "string" },
    round: { type: "string" },
    offset: { type: "string" },
    steps: { type: "string" },
    flip: { type: "boolean", default: false },
    from: { type: "string" },
    to: { type: "string" },
  },
});
const name = values.case as TraceCase | undefined;
const round = Number(values.round);
const offset = Number(values.offset);
const steps = Number(values.steps);
if (name === undefined || !TRACE_CASES.includes(name)) throw new RangeError(`--case is one of ${TRACE_CASES.join(", ")}, not ${String(values.case)}.`);
if (![round, offset, steps].every((value) => Number.isSafeInteger(value) && value >= 0) || steps < 1) {
  throw new RangeError("--round and --offset need a whole number of 0 or more, and --steps a whole number above 0.");
}
const from = values.from as TraceLevel | undefined;
const to = values.to as TraceLevel | undefined;
if ((from === undefined) !== (to === undefined)) throw new RangeError("Give --from and --to together.");
for (const level of [from, to]) {
  if (level !== undefined && !TRACE_LEVELS.includes(level)) throw new RangeError(`A level is one of ${TRACE_LEVELS.join(", ")}, not ${String(level)}.`);
}
if (values.flip && from !== undefined) throw new RangeError("Give --flip or two levels, not the two.");

/** An exporter that drops each span: the cost of the network is not a cost of this package. */
const DROP: SpanExporter = {
  export: (_spans, done) => done({ code: 0 }),
  shutdown: async () => {},
};

/** The context of each sample: the root context, or with two levels a context with an active span that records. */
let active: Context = context.active();
if (from !== undefined) {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  otelTrace.setGlobalTracerProvider(new TracerProvider({ spanProcessors: [new BatchSpanProcessor({ exporter: DROP })] }));
  active = otelTrace.setSpan(context.active(), otelTrace.getTracer("trace-cost").startSpan("sample"));
}

/** The SQL text of each case: a point read by the key, and a range read of 10 rows. */
const SQL: Readonly<Record<TraceCase, string>> = {
  get: "SELECT id, kind, at, body FROM events WHERE id = ?",
  all: "SELECT id, kind, at FROM events WHERE id >= ? ORDER BY id LIMIT 10",
};

/** The keys of the reads: one seeded list, the same for each source. */
const random = mulberry32(seedOf("sqlite trace-cost keys"));
const KEYS = Array.from({ length: 4096 }, () => 1 + Math.floor(random() * TRACE_EVENTS));

/** A sum of the rows that each read gives, so the engine cannot leave a read out. */
let check = 0;

/** The time of the work of the flip at each statement, in milliseconds: a tenth of the time of a read, from the probe. */
let flipMs = 0;

/** The trace of the flip: a wait of `flipMs` at each statement, and no span. */
function flipTrace(): SqlTrace {
  return {
    statement() {
      const start = performance.now();
      while (performance.now() - start < flipMs) check += 0;
      return undefined;
    },
    transaction: (_facts, work) => work(),
  };
}

/** The attributes of the span of `sqliteTrace()` for the statement of each case. The two cases read the same table. */
const ATTRIBUTES: Attributes = {
  "db.system.name": "sqlite",
  "db.operation.name": "SELECT",
  "db.collection.name": "events",
  "db.query.summary": "SELECT events",
};

/** This function gives the trace of a level of `TRACE_LEVELS`, or `undefined` for the level `none`. */
function levelTrace(level: TraceLevel): SqlTrace | undefined {
  if (level === "none") return undefined;
  if (level === "trace") return sqliteTrace();
  const transactionOf: SqlTrace["transaction"] = (_facts, work) => work();
  if (level === "call") return { statement: () => undefined, transaction: transactionOf };
  const tracer = otelTrace.getTracer("trace-cost");
  const options = level === "attributes" ? { kind: SpanKind.CLIENT, attributes: ATTRIBUTES } : { kind: SpanKind.CLIENT };
  return {
    statement() {
      const parent = context.active();
      if (otelTrace.getSpan(parent)?.isRecording() !== true || level === "check") return undefined;
      const span = tracer.startSpan("SELECT events", options, parent);
      return { end: () => span.end() };
    },
    transaction: transactionOf,
  };
}

/** This function gives the trace of one source. */
function traceFor(source: ChildSource): SqlTrace | undefined {
  if (from !== undefined && to !== undefined) return levelTrace(source === "candidate" ? to : from);
  if (source !== "candidate") return undefined;
  return values.flip ? flipTrace() : sqliteTrace();
}

const folder = mkdtempSync(join(tmpdir(), "sqlite-trace-cost-"));
const file = join(folder, "events.db");
const writer = openDatabase(file);
writer.exec("CREATE TABLE events (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, at INTEGER NOT NULL, body TEXT NOT NULL)");
transaction(writer, () => {
  const insert = writer.prepare("INSERT INTO events (id, kind, at, body) VALUES (?, ?, ?, ?)");
  for (let id = 1; id <= TRACE_EVENTS; id++) insert.run(id, `kind-${id % 17}`, 1_700_000_000_000 + id, `body ${id} `.padEnd(96, "x"));
});
writer.close();

/**
 * The order of the opens turns each round, through the 6 orders of the 3 sources. The place of a connection in memory
 * can change the time of its reads. Thus no source has the same place in each round.
 */
const ORDERS: readonly (readonly ChildSource[])[] = [
  ["base", "candidate", "copy"],
  ["candidate", "copy", "base"],
  ["copy", "base", "candidate"],
  ["base", "copy", "candidate"],
  ["copy", "candidate", "base"],
  ["candidate", "base", "copy"],
];
const connections = {} as Record<ChildSource, DatabaseSync>;
const statements = {} as Record<ChildSource, StatementSync>;
for (const source of ORDERS[round % ORDERS.length] ?? CHILD_SOURCES) {
  const trace = traceFor(source);
  connections[source] = openDatabase(file, trace === undefined ? {} : { trace });
  statements[source] = connections[source].prepare(SQL[name]);
}

/** This function does `calls` reads of one source, and gives the time in milliseconds. */
function burst(source: ChildSource, calls: number): number {
  const statement = statements[source];
  const start = performance.now();
  if (name === "get") {
    for (let call = 0; call < calls; call++) check += (statement.get(KEYS[call & 4095] ?? 1) as { id: number }).id;
  } else {
    for (let call = 0; call < calls; call++) check += (statement.all(KEYS[call & 4095] ?? 1) as unknown[]).length;
  }
  return performance.now() - start;
}

// The count of reads of a sample: about TRACE_SAMPLE_MS on the base, after a warm burst
burst("base", 2000);
const probe = burst("base", 2000);
const calls = Math.max(100, Math.round((2000 * TRACE_SAMPLE_MS) / Math.max(probe, 0.001)));
flipMs = probe / 2000 / 10;

const child = await pairedChild({
  case: name,
  round,
  offset,
  steps,
  sample: {
    base: async () => context.with(active, () => burst("base", calls)),
    candidate: async () => context.with(active, () => burst("candidate", calls)),
    copy: async () => context.with(active, () => burst("copy", calls)),
  },
});

for (const source of CHILD_SOURCES) connections[source].close();
rmSync(folder, { recursive: true, force: true });
process.stdout.write(`${JSON.stringify({ ...child.records, calls, check })}\n`);
