/**
 * The spans of a connection on the API of OpenTelemetry: a CLIENT span for each statement and for each transaction.
 * Each prune and each redaction of a log gets an INTERNAL span and a log record. The spans have the attributes of the
 * database conventions. This entry is the only part of the package that imports `@opentelemetry/api` and
 * `@mark1russell7/otel-ts`.
 *
 * @packageDocumentation
 */
import { diagnostics, type Diagnostics, type DiagnosticsOptions } from "@mark1russell7/otel-ts/log";
import {
  context,
  ProxyTracer,
  ProxyTracerProvider,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type Span,
  type Tracer,
} from "@opentelemetry/api";
import { sqliteFault } from "./faults.ts";
import type { OperationFacts, OperationSpan, SqlTrace, StatementFacts, StatementSpan, TransactionFacts } from "./trace.ts";

/** The name of the tracer of this package. */
export const SQLITE_TRACER = "@mark1russell7/sqlite";

/** The options of `sqliteTrace`. */
export interface SqliteTraceOptions {
  /** This value is the tracer of the spans. The default is the tracer `@mark1russell7/sqlite` of the global provider. */
  readonly tracer?: Tracer | undefined;
  /**
   * This text is the attribute `db.namespace` of each span: the name of the database that the application gives. For
   * example, it is `store` or the file name with no folder. It is the name at the open of the connection. The default is no
   * attribute. Do not give a path with a home folder or a user name: each span holds the name.
   */
  readonly namespace?: string | undefined;
  /**
   * This value is the logger provider of the log record of each prune and each redaction. The default is the global
   * logger provider of the API. A library leaves it out.
   */
  readonly loggerProvider?: DiagnosticsOptions["provider"] | undefined;
}

/** The first word of the operation of each kind of transaction. */
const BEGINS: Readonly<Record<TransactionFacts["kind"], string>> = {
  write: "BEGIN IMMEDIATE",
  synced: "BEGIN IMMEDIATE",
  read: "BEGIN DEFERRED",
  savepoint: "SAVEPOINT",
};

/** This function gives the attributes of the span of a statement. */
function statementAttributes(facts: StatementFacts, namespace: string | undefined): Attributes {
  const attributes: Attributes = { "db.system.name": "sqlite" };
  if (namespace !== undefined) attributes["db.namespace"] = namespace;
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

/**
 * This function tells if a context has a span that records. Only then does a statement get a span. The root context
 * has no span. With no SDK, each context is the root context, so the check stops at the first comparison.
 */
function records(parent: Context): boolean {
  return parent !== ROOT_CONTEXT && trace.getSpan(parent)?.isRecording() === true;
}

/** The delegate of a global tracer provider with no SDK: the no-op provider of the API. */
const NO_SDK = new ProxyTracerProvider().getDelegate();

/**
 * This function tells if a program registered a tracer provider of an SDK on the global API. A global provider of a
 * different copy of the API is not a `ProxyTracerProvider` of this copy, so the function gives true. Then the statements
 * get spans when a span records.
 */
function sdkRegistered(): boolean {
  const provider = trace.getTracerProvider();
  return !(provider instanceof ProxyTracerProvider) || provider.getDelegate() !== NO_SDK;
}

/** This function always gives true: a tracer that is not a tracer of the global API can always make a span. */
const always = (): boolean => true;

/**
 * This function does one operation, for example a prune, in an INTERNAL span when the active span records. Then it emits
 * one log record with the facts of the span: INFO for a result, ERROR with the error record for an error. The log record
 * is in the context of the span, so it has the trace id and the span id of the span.
 */
function inOperation<T>(tracer: Tracer, log: Diagnostics, namespace: string | undefined, facts: OperationFacts, work: (span: OperationSpan) => T): T {
  const parent = context.active();
  const name = `${facts.operation} ${facts.collection}`;
  const attributes: Record<string, string | number | boolean> = {
    "db.system.name": "sqlite",
    ...(namespace === undefined ? {} : { "db.namespace": namespace }),
    "db.operation.name": facts.operation,
    "db.collection.name": facts.collection,
  };
  const span = records(parent) ? tracer.startSpan(name, { kind: SpanKind.INTERNAL, attributes }, parent) : undefined;
  const handle: OperationSpan = {
    set(more: Readonly<Record<string, string | number | boolean>>): void {
      Object.assign(attributes, more);
      span?.setAttributes(more);
    },
  };
  const run = (): T => {
    let result: T;
    try {
      result = work(handle);
    } catch (error) {
      if (span !== undefined) fail(span, error);
      log.error(`The operation ${name} failed.`, error, attributes);
      throw error;
    }
    log.info(name, attributes);
    return result;
  };
  try {
    return span === undefined ? run() : context.with(trace.setSpan(parent, span), run);
  } finally {
    span?.end();
  }
}

/**
 * This function gives a trace on the API of OpenTelemetry, for the option `trace` of `openDatabase` or for
 * `traceConnection`.
 *
 * - Each statement gets a CLIENT span, a child of the active span. The name is the short name of the statement, for
 *   example `SELECT events`. The attributes are `db.system.name`, `db.operation.name`, `db.collection.name` and
 *   `db.query.summary`, and `db.namespace` with the option `namespace`. No attribute holds the SQL text or a bound
 *   value. The span has no `db.query.text`: a text can hold a literal, and SQLite can read a double-quoted name as a
 *   text value.
 * - With no SDK at the `prepare` of a statement, the statement keeps the methods of the driver. A run of it has no cost
 *   of the trace, and it does not get a span at any time. Thus register the SDK before you open the database, as the docs of
 *   OpenTelemetry tell. This applies to the default tracer and to each other tracer of the global API (a `ProxyTracer`).
 *   A tracer of a provider that you give always traces.
 * - A traced statement with no active span that records gets no span. The cost of the statement is then one check.
 * - Each transaction gets a CLIENT span with its statements as children. The attribute `sqlite.transaction.kind` tells
 *   its kind, and `sqlite.transaction.commit` is false for a dry run.
 * - A fault of SQLite sets the status ERROR, with the kind of the fault as `error.type`, for example `busy` or `locked`.
 * - Each prune and each redaction of a log gets an INTERNAL span, for example `prune events`. Its transaction is a
 *   child of that span. The attribute `db.operation.name` is `prune` or `redact`. The facts of the result are
 *   attributes, for example `sqlite.prune.count`. No attribute holds an event body or the reason of a redaction.
 * - Each prune and each redaction also emits one log record through `@mark1russell7/otel-ts/log`, with the same
 *   attributes. The level is INFO for a result. For an error, the level is ERROR, with the error record. With no
 *   logger provider, the record goes nowhere.
 *
 * @param options - The tracer, the name of the database and the logger provider.
 */
export function sqliteTrace(options: SqliteTraceOptions = {}): SqlTrace {
  const tracer = options.tracer ?? trace.getTracer(SQLITE_TRACER);
  const namespace = options.namespace;
  if (namespace !== undefined && (typeof namespace !== "string" || namespace === "")) {
    throw new RangeError(`The namespace is a name that is not empty, not ${JSON.stringify(namespace)}.`);
  }
  const log = diagnostics(SQLITE_TRACER, options.loggerProvider === undefined ? {} : { provider: options.loggerProvider });
  return {
    operation<T>(facts: OperationFacts, work: (span: OperationSpan) => T): T {
      return inOperation(tracer, log, namespace, facts, work);
    },
    live: tracer instanceof ProxyTracer ? sdkRegistered : always,
    statement(facts: () => StatementFacts): StatementSpan | undefined {
      if (!records(context.active())) return undefined;
      const known = facts();
      const span = tracer.startSpan(known.summary === "" ? "sqlite" : known.summary, { kind: SpanKind.CLIENT, attributes: statementAttributes(known, namespace) });
      return {
        end(error?: unknown): void {
          if (error !== undefined) fail(span, error);
          span.end();
        },
      };
    },
    transaction<T>(facts: TransactionFacts, work: () => T): T {
      const parent = context.active();
      if (!records(parent)) return work();
      const span = tracer.startSpan(
        facts.kind === "savepoint" ? "SAVEPOINT" : `${facts.kind} transaction`,
        {
          kind: SpanKind.CLIENT,
          attributes: {
            "db.system.name": "sqlite",
            ...(namespace === undefined ? {} : { "db.namespace": namespace }),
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
