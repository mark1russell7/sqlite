/**
 * The spans of a connection on the API of OpenTelemetry: a CLIENT span for each statement and for each transaction.
 * The spans have the attributes of the database conventions. This entry is the only part of the package that imports
 * `@opentelemetry/api`.
 *
 * @packageDocumentation
 */
import { context, SpanKind, SpanStatusCode, trace, type Attributes, type Span, type Tracer } from "@opentelemetry/api";
import { sqliteFault } from "./faults.ts";
import type { SqlTrace, StatementFacts, StatementSpan, TransactionFacts } from "./trace.ts";

/** The name of the tracer of this package. */
export const SQLITE_TRACER = "@mark1russell7/sqlite";

/** The options of `sqliteTrace`. */
export interface SqliteTraceOptions {
  /** This value is the tracer of the spans. The default is the tracer `@mark1russell7/sqlite` of the global provider. */
  readonly tracer?: Tracer | undefined;
}

/** The first word of the operation of each kind of transaction. */
const BEGINS: Readonly<Record<TransactionFacts["kind"], string>> = {
  write: "BEGIN IMMEDIATE",
  synced: "BEGIN IMMEDIATE",
  read: "BEGIN DEFERRED",
  savepoint: "SAVEPOINT",
};

/** This function gives the attributes of the span of a statement. */
function statementAttributes(facts: StatementFacts): Attributes {
  const attributes: Attributes = { "db.system.name": "sqlite" };
  if (facts.operation !== "") attributes["db.operation.name"] = facts.operation;
  if (facts.collection !== undefined) attributes["db.collection.name"] = facts.collection;
  if (facts.summary !== "") attributes["db.query.summary"] = facts.summary;
  if (facts.batchSize !== undefined) attributes["db.operation.batch.size"] = facts.batchSize;
  return attributes;
}

/**
 * This function sets the status ERROR and the type of the error on a span. A fault of SQLite gives its kind, for example
 * `busy`, its result code and its action. The span gets no message: the message of SQLite can hold a part of the SQL text.
 */
function fail(span: Span, error: unknown): void {
  const fault = sqliteFault(error);
  if (fault !== undefined) {
    span.setAttributes({ "error.type": fault.kind, "db.response.status_code": String(fault.extendedCode), "sqlite.fault.action": fault.action });
    span.setStatus({ code: SpanStatusCode.ERROR, message: `SQLite fault ${fault.kind}` });
    return;
  }
  const type = error instanceof Error ? error.constructor.name || error.name : "_OTHER";
  span.setAttribute("error.type", type);
  span.setStatus({ code: SpanStatusCode.ERROR, message: type });
}

/** This function tells if the active context has a span that records. Only then does a statement get a span. */
function parentRecords(): boolean {
  return trace.getSpan(context.active())?.isRecording() === true;
}

/**
 * This function gives a trace on the API of OpenTelemetry, for the option `trace` of `openDatabase` or for
 * `traceConnection`.
 *
 * - Each statement gets a CLIENT span, a child of the active span. The name is the short name of the statement, for
 *   example `SELECT events`. The attributes are `db.system.name`, `db.operation.name`, `db.collection.name` and
 *   `db.query.summary`. No attribute holds the SQL text or a bound value.
 * - A statement with no active span that records gets no span. With no SDK, the cost of a statement is this one check.
 * - Each transaction gets a CLIENT span with its statements as children. The attribute `sqlite.transaction.kind` tells
 *   its kind, and `sqlite.transaction.commit` is false for a dry run.
 * - A fault of SQLite sets the status ERROR, with the kind of the fault as `error.type`, for example `busy` or `locked`.
 *
 * @param options - The tracer.
 */
export function sqliteTrace(options: SqliteTraceOptions = {}): SqlTrace {
  const tracer = options.tracer ?? trace.getTracer(SQLITE_TRACER);
  return {
    statement(facts: () => StatementFacts): StatementSpan | undefined {
      if (!parentRecords()) return undefined;
      const known = facts();
      const span = tracer.startSpan(known.summary === "" ? "sqlite" : known.summary, { kind: SpanKind.CLIENT, attributes: statementAttributes(known) });
      return {
        end(error?: unknown): void {
          if (error !== undefined) fail(span, error);
          span.end();
        },
      };
    },
    transaction<T>(facts: TransactionFacts, work: () => T): T {
      const parent = context.active();
      if (trace.getSpan(parent)?.isRecording() !== true) return work();
      const span = tracer.startSpan(
        facts.kind === "savepoint" ? "SAVEPOINT" : `${facts.kind} transaction`,
        {
          kind: SpanKind.CLIENT,
          attributes: {
            "db.system.name": "sqlite",
            "db.operation.name": BEGINS[facts.kind],
            "sqlite.transaction.kind": facts.kind,
            "sqlite.transaction.commit": facts.commit,
          },
        },
        parent,
      );
      let result: T;
      try {
        result = context.with(trace.setSpan(parent, span), work);
      } catch (error) {
        fail(span, error);
        span.end();
        throw error;
      }
      span.end();
      return result;
    },
  };
}
