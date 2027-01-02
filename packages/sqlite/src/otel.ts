/**
 * The spans of a connection on the API of OpenTelemetry: a CLIENT span for each statement and for each transaction.
 * Each prune and each redaction of a log gets an INTERNAL span and a log record. Each request to the worker of checkpoints
 * gets an INTERNAL span, a duration metric and a log record. Each file of the request gets a child span. The copy and the
 * check of the databases of a folder get the same signals.
 *
 * The spans have the attributes of the database conventions. This entry is the only part of the package that imports
 * `@opentelemetry/api` and `@mark1russell7/otel-ts`.
 *
 * @packageDocumentation
 */
import { diagnostics, type Diagnostics, type DiagnosticsOptions } from "@mark1russell7/otel-ts/log";
import {
  context,
  metrics,
  ProxyTracer,
  ProxyTracerProvider,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type Histogram,
  type MeterProvider,
  type Span,
  type Tracer,
} from "@opentelemetry/api";
import type { CheckpointOutcome, CheckpointRequestKind, CheckpointTelemetry, LogStartOutcome } from "./checkpoint-worker.ts";
import { sqliteFault, systemCode } from "./faults.ts";
import type { FileOperation, FileOutcome, FileTelemetry } from "./file-facts.ts";
import type { DatabaseFacts, FileCopy, FolderOperation, FolderTelemetry } from "./folder-facts.ts";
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
   * This value turns on the histogram `STATEMENT_DURATION`: the time of each statement and each transaction. The default is
   * `false`, because the metric costs time at each statement, also with no active span.
   */
  readonly durations?: boolean | undefined;
  /** This value is the meter provider of the histogram. The default is the global meter provider. */
  readonly meterProvider?: MeterProvider | undefined;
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
  const type = errorType(error);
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
 * is in the context of the span, so it has the trace id and the span id of the span. The time goes to the histogram.
 */
function inOperation<T>(tracer: Tracer, log: Diagnostics, duration: () => Histogram, namespace: string | undefined, facts: OperationFacts, work: (span: OperationSpan) => T): T {
  const parent = context.active();
  const name = facts.collection === "" ? facts.operation : `${facts.operation} ${facts.collection}`;
  const attributes: Record<string, string | number | boolean> = {
    "db.system.name": "sqlite",
    ...(namespace === undefined ? {} : { "db.namespace": namespace }),
    "db.operation.name": facts.operation,
    ...(facts.collection === "" ? {} : { "db.collection.name": facts.collection }),
  };
  const span = records(parent) ? tracer.startSpan(name, { kind: SpanKind.INTERNAL, attributes }, parent) : undefined;
  const handle: OperationSpan = {
    set(more: Readonly<Record<string, string | number | boolean>>): void {
      Object.assign(attributes, more);
      span?.setAttributes(more);
    },
  };
  const from = performance.now();
  const measure = (error?: unknown): void => {
    duration().record((performance.now() - from) / 1000, durationAttributes({ operation: facts.operation, collection: facts.collection === "" ? undefined : facts.collection }, namespace, error));
  };
  const run = (): T => {
    let result: T;
    try {
      result = work(handle);
    } catch (error) {
      measure(error);
      if (span !== undefined) fail(span, error);
      log.error(`The operation ${name} failed.`, error, attributes);
      throw error;
    }
    measure();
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
 *   child of that span. The restore of the prunes in a salvage gets such a span too. The attribute `db.operation.name`
 *   is `prune`, `redact` or `restore`. The facts of the result are attributes, for example `sqlite.prune.count`. No attribute holds an event body or the reason of a redaction.
 * - `eraseFreeSpace` gives the span `erase`, with no `db.collection.name`, because it writes the whole file.
 * - Each of these operations also emits one log record through `@mark1russell7/otel-ts/log`, with the same
 *   attributes. The level is INFO for a result. For an error, the level is ERROR, with the error record. With no
 *   logger provider, the record goes nowhere.
 * - Each of these operations adds its time in seconds to the histogram `OPERATION_DURATION`, also with no active span and
 *   with no option. Its attributes are `db.system.name`, `db.namespace`, `db.operation.name`, `db.collection.name` and,
 *   for an error, `error.type`.
 * - With the option `durations`, each statement and each transaction adds its time in seconds to the histogram
 *   `STATEMENT_DURATION`, also with no active span. Its attributes are `db.system.name`, `db.namespace`,
 *   `db.operation.name`, `db.collection.name` and, for an error, `error.type`. The time of `iterate` goes to its last row.
 *   The time of a transaction also has `sqlite.transaction.kind`, so its BEGIN statement is a different series.
 *
 * @param options - The tracer, the name of the database, the metric and its provider, and the logger provider.
 */
export function sqliteTrace(options: SqliteTraceOptions = {}): SqlTrace {
  const tracer = options.tracer ?? trace.getTracer(SQLITE_TRACER);
  const namespace = options.namespace;
  if (namespace !== undefined && (typeof namespace !== "string" || namespace === "")) {
    throw new RangeError(`The namespace is a name that is not empty, not ${JSON.stringify(namespace)}.`);
  }
  const log = diagnostics(SQLITE_TRACER, options.loggerProvider === undefined ? {} : { provider: options.loggerProvider });
  const duration = options.durations === true ? histogram(options, STATEMENT_DURATION, "The time of one statement or one transaction of SQLite.") : undefined;
  const operationDuration = histogram(options, OPERATION_DURATION, "The time of one prune, redaction, restore or erase.");
  return {
    operation<T>(facts: OperationFacts, work: (span: OperationSpan) => T): T {
      return inOperation(tracer, log, operationDuration, namespace, facts, work);
    },
    live: duration === undefined && tracer instanceof ProxyTracer ? sdkRegistered : always,
    statement(facts: () => StatementFacts): StatementSpan | undefined {
      const parent = context.active();
      const traced = records(parent);
      if (!traced && duration === undefined) return undefined;
      const known = facts();
      const span = traced ? tracer.startSpan(known.summary === "" ? "sqlite" : known.summary, { kind: SpanKind.CLIENT, attributes: statementAttributes(known, namespace) }, parent) : undefined;
      const from = duration === undefined ? 0 : performance.now();
      return {
        end(error?: unknown): void {
          // The context of the span gives the exemplar of the metric its trace
          duration?.().record((performance.now() - from) / 1000, durationAttributes(known, namespace, error), span === undefined ? parent : trace.setSpan(parent, span));
          if (span === undefined) return;
          if (error !== undefined) fail(span, error);
          span.end();
        },
      };
    },
    transaction<T>(facts: TransactionFacts, work: () => T): T {
      if (duration === undefined) return transactionSpan(facts, work, () => undefined);
      const from = performance.now();
      return transactionSpan(facts, work, (error) => duration().record((performance.now() - from) / 1000, { ...durationAttributes({ operation: BEGINS[facts.kind], collection: undefined }, namespace, error), "sqlite.transaction.kind": facts.kind }));
    },
  };

  /** This function does the work in the span of a transaction. `end` gets the error of the work, or `undefined`, in the context of the span. */
  function transactionSpan<T>(facts: TransactionFacts, work: () => T, end: (error?: unknown) => void): T {
    const parent = context.active();
    const both = (): T => {
      let result: T;
      try {
        result = work();
      } catch (error) {
        end(error);
        throw error;
      }
      end();
      return result;
    };
    if (!records(parent)) return both();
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
      result = context.with(trace.setSpan(parent, span), both);
    } catch (error) {
      fail(span, error);
      span.end();
      throw error;
    }
    span.end();
    return result;
  }
}

/** This function gives the attributes of the time of a statement or a transaction. Each value is from a small set. */
function durationAttributes(facts: Pick<StatementFacts, "operation" | "collection">, namespace: string | undefined, error: unknown): Attributes {
  const attributes: Attributes = { "db.system.name": "sqlite" };
  if (namespace !== undefined) attributes["db.namespace"] = namespace;
  if (facts.operation !== "") attributes["db.operation.name"] = facts.operation;
  if (facts.collection !== undefined) attributes["db.collection.name"] = facts.collection;
  if (error !== undefined) attributes["error.type"] = errorType(error);
  return attributes;
}

/** The name of the histogram of the time of each prune, redaction, restore and erase, in seconds. */
export const OPERATION_DURATION = "sqlite.operation.duration";

/** The name of the histogram of the time of each statement and each transaction, in seconds. The database conventions give the name. */
export const STATEMENT_DURATION = "db.client.operation.duration";

/**
 * The limits of the buckets of each duration histogram, in seconds. The first nine are the limits of the database
 * conventions of OpenTelemetry. The last two are for a large file. The default limits of the SDK are for milliseconds, and
 * they put each time below 5 seconds into one bucket.
 */
const DURATION_BUCKETS = [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 10, 60, 300];

/**
 * This function gives a function that gives a duration histogram. The global meter provider of the API has no proxy, so a
 * histogram from before the start of the SDK loses each value. Thus the function makes the histogram at its first use,
 * and again when the global provider changes.
 */
function histogram(options: { readonly meterProvider?: MeterProvider | undefined }, name: string, description: string): () => Histogram {
  let made: { readonly provider: MeterProvider; readonly histogram: Histogram } | undefined;
  return () => {
    const provider = options.meterProvider ?? metrics.getMeterProvider();
    if (made?.provider !== provider) {
      const histogram = provider.getMeter(SQLITE_TRACER).createHistogram(name, { unit: "s", description, advice: { explicitBucketBoundaries: DURATION_BUCKETS } });
      made = { provider, histogram };
    }
    return made.histogram;
  };
}

/** The name of the histogram of the time of each request to the worker of checkpoints, in seconds. */
export const CHECKPOINT_REQUEST_DURATION = "sqlite.checkpoint.request.duration";

/** The kinds of outcomes of each kind of request, in a fixed order. Each kind gives one count attribute, also for 0. */
const OUTCOME_KINDS: Readonly<Record<CheckpointRequestKind, readonly string[]>> = {
  pause: [],
  round: ["copied", "fault"],
  "start-log": ["started", "held", "busy", "pending", "fault"],
};

/** The options of `checkpointTelemetry`. */
export interface CheckpointTelemetryOptions {
  /** This value is the tracer of the spans. The default is the tracer `@mark1russell7/sqlite` of the global provider. */
  readonly tracer?: Tracer | undefined;
  /** This value is the meter provider of the duration metric. The default is the global meter provider. */
  readonly meterProvider?: MeterProvider | undefined;
  /** This value is the logger provider of the log record of each request. The default is the global logger provider. */
  readonly loggerProvider?: DiagnosticsOptions["provider"] | undefined;
}

/**
 * This function gives the telemetry of the requests to the worker of checkpoints, for the option `telemetry` of
 * `startCheckpointWorker`.
 *
 * - Each request gets an INTERNAL span, a child of the active span at the call. The name is `checkpoint pause`,
 *   `checkpoint round` or `checkpoint start-log`. The attributes are `db.system.name` and `db.operation.name`. A round
 *   and a log start also have the count of files `sqlite.checkpoint.files` and a count of each kind of outcome, for
 *   example `sqlite.checkpoint.busy`. The time of a pause is the wait for the end of the round in progress.
 * - Each file of a round or a log start gets a child span, for example `checkpoint round file`. Its times are the times
 *   of the thread of the worker. The attribute `sqlite.checkpoint.outcome` is the kind of the outcome. No attribute
 *   holds a path or the name of a file.
 * - A different connection can stop a copy before its end. Such a file has `sqlite.checkpoint.partial` as true, and the
 *   span of the round has the count of these files as `sqlite.checkpoint.partials`.
 * - A request fails when the worker rejects it or when an outcome is a fault. The span then has the status ERROR, and
 *   `error.type` is the kind of the fault of SQLite, for example `io`. With more than one fault, it is the first kind.
 * - Each request adds its time in seconds to the histogram `CHECKPOINT_REQUEST_DURATION`, with `db.system.name`,
 *   `db.operation.name` and `error.type` for a request that failed.
 * - Each request emits one log record through `@mark1russell7/otel-ts/log` in the context of its span. The level is INFO,
 *   and ERROR with the error record for a request that failed.
 *
 * @param options - The tracer, the meter provider and the logger provider.
 */
export function checkpointTelemetry(options: CheckpointTelemetryOptions = {}): CheckpointTelemetry {
  const tracer = options.tracer ?? trace.getTracer(SQLITE_TRACER);
  const duration = histogram(options, CHECKPOINT_REQUEST_DURATION, "The time of one request to the worker of checkpoints.");
  const log = diagnostics(SQLITE_TRACER, options.loggerProvider === undefined ? {} : { provider: options.loggerProvider });
  return {
    request(kind: CheckpointRequestKind) {
      const parent = context.active();
      const name = `checkpoint ${kind}`;
      const base = { "db.system.name": "sqlite", "db.operation.name": kind };
      const span = tracer.startSpan(name, { kind: SpanKind.INTERNAL, attributes: base }, parent);
      const from = performance.now();
      let ended = false;
      return {
        end(outcomes: readonly (CheckpointOutcome | LogStartOutcome)[], error?: unknown): void {
          if (ended) return;
          ended = true;
          const seconds = (performance.now() - from) / 1000;
          const facts: Record<string, string | number | boolean> = { ...base };
          if (kind !== "pause") facts["sqlite.checkpoint.files"] = outcomes.length;
          for (const outcome of OUTCOME_KINDS[kind]) facts[`sqlite.checkpoint.${outcome}`] = outcomes.filter((one) => one.kind === outcome).length;
          if (kind === "round") facts["sqlite.checkpoint.partials"] = outcomes.filter((one) => one.kind === "copied" && one.busy).length;
          const own = trace.setSpan(parent, span);
          span.setAttributes(facts);
          for (const outcome of outcomes) fileSpan(tracer, own, name, base, outcome);
          const cause = error ?? outcomes.map(outcomeError).find((one) => one !== undefined);
          context.with(own, () => {
            // In the context of the span, an exemplar of the metric has the id of the trace
            duration().record(seconds, cause === undefined ? base : { ...base, "error.type": errorType(cause) });
            if (cause === undefined) return log.info(name, facts);
            fail(span, cause);
            log.error(`The request ${name} failed.`, cause, facts);
          });
          span.end();
        },
      };
    },
  };
}

/**
 * This function gives the error of an outcome that is a fault. The error has the result code of SQLite, so `sqliteFault`
 * reads its kind. It does not have the message of the worker, because a message can hold a path.
 */
function outcomeError(outcome: CheckpointOutcome | LogStartOutcome): Error | undefined {
  if (outcome.kind !== "fault") return undefined;
  const error = new Error("The worker of checkpoints got a fault for a file.");
  return outcome.errcode === undefined ? error : Object.assign(error, { code: "ERR_SQLITE_ERROR", errcode: outcome.errcode });
}

/** This function makes the span of the work of the worker on one file, from the times of the outcome. */
function fileSpan(tracer: Tracer, parent: Context, name: string, base: Attributes, outcome: CheckpointOutcome | LogStartOutcome): void {
  if (outcome.at === undefined) return;
  const attributes: Attributes = { ...base, "sqlite.checkpoint.outcome": outcome.kind };
  if ("busy" in outcome) attributes["sqlite.checkpoint.partial"] = outcome.busy;
  if ("log" in outcome) attributes["sqlite.checkpoint.log_pages"] = outcome.log;
  if ("checkpointed" in outcome) attributes["sqlite.checkpoint.checkpointed_pages"] = outcome.checkpointed;
  const span = tracer.startSpan(`${name} file`, { kind: SpanKind.INTERNAL, attributes, startTime: outcome.at }, parent);
  const error = outcomeError(outcome);
  if (error !== undefined) fail(span, error);
  span.end(outcome.at + outcome.ms);
}

/** This function gives the `error.type` of an error: the kind of a fault of SQLite, or the name of the class of the error. */
function errorType(error: unknown): string {
  const fault = sqliteFault(error);
  if (fault !== undefined) return fault.kind;
  return error instanceof Error ? error.constructor.name || error.name : "_OTHER";
}

/** The name of the histogram of the time of the copy or the check of each database of a folder, in seconds. */
export const FOLDER_DATABASE_DURATION = "sqlite.folder.database.duration";

/** The name of the histogram of the time of the copy of each file of a folder that is not a database, in seconds. */
export const FOLDER_FILE_DURATION = "sqlite.folder.file.duration";

/** The options of `folderTelemetry`: the tracer, the meter provider and the logger provider. */
export type FolderTelemetryOptions = CheckpointTelemetryOptions;

/**
 * This function gives the `error.type` of an error that stopped the work on a folder. A fault of SQLite gives its kind,
 * and an error of the file system gives its code, for example `ENOENT`.
 */
function folderErrorType(error: unknown): string {
  return systemCode(error) ?? errorType(error);
}

/** This function gives the `error.type` of the problem of a database or a different file, or `undefined` for a good one. */
function problemType(facts: DatabaseFacts & Partial<Pick<FileCopy, "code">>): string | undefined {
  return facts.problem === null ? undefined : (facts.fault ?? facts.code ?? "_OTHER");
}

/**
 * This function gives the telemetry of the work on the databases of a folder, for the option `telemetry` of
 * `copyDatabases`, `checkDatabases` and `copyFolder`.
 *
 * - The work on a folder gets an INTERNAL span, a child of the active span. The name is `folder copy` or `folder check`.
 *   The attributes are `db.system.name` and `db.operation.name`. The result adds the count of files
 *   `sqlite.folder.files`, their size `sqlite.folder.bytes` and the count of problems `sqlite.folder.problems`.
 * - Each database gets a child span, for example `folder copy database`, with `sqlite.database.bytes`,
 *   `sqlite.database.tables` and `sqlite.database.rows`.
 * - A database with a problem sets the status ERROR on its span and on the span of the folder. An error that stops the
 *   work does the same. The `error.type` is the kind of the fault of SQLite, for example `corrupt`. The span of the folder
 *   has the kind of the first problem.
 * - Each database adds its time in seconds to the histogram `FOLDER_DATABASE_DURATION`, with `db.system.name` and
 *   `db.operation.name`. A database with a problem also has `error.type`.
 * - Each other file of `copyFolder` gets the child span `folder copy file` with `sqlite.file.bytes`, and adds its time to the
 *   histogram `FOLDER_FILE_DURATION`. Its `error.type` can be a code of the file system, for example `EACCES`.
 * - The work on a folder emits one log record through `@mark1russell7/otel-ts/log` in the context of its span. The level is
 *   INFO, and ERROR with the error record for a problem.
 * - No span, metric or log record holds a path, the name of a file or a table, or the message of a problem.
 *
 * @param options - The tracer, the meter provider and the logger provider.
 */
export function folderTelemetry(options: FolderTelemetryOptions = {}): FolderTelemetry {
  const tracer = options.tracer ?? trace.getTracer(SQLITE_TRACER);
  const duration = histogram(options, FOLDER_DATABASE_DURATION, "The time of the copy or the check of one database of a folder.");
  const fileDuration = histogram(options, FOLDER_FILE_DURATION, "The time of the copy of one file of a folder that is not a database.");
  const log = diagnostics(SQLITE_TRACER, options.loggerProvider === undefined ? {} : { provider: options.loggerProvider });

  /** This function does the work in its span. `read` gives the facts of a result, and `end` gets them in the context of the span. */
  const observed = <T>(name: string, base: Facts, work: () => T, read: (result: T) => FolderResult, end: (result: FolderResult) => void): T => {
    const parent = context.active();
    const span = tracer.startSpan(name, { kind: SpanKind.INTERNAL, attributes: base }, parent);
    return context.with(trace.setSpan(parent, span), () => {
      const close = (result: FolderResult): void => {
        span.setAttributes(result.facts);
        if (result.problem !== undefined) {
          span.setAttribute("error.type", result.problem);
          span.setStatus({ code: SpanStatusCode.ERROR, message: result.problem });
        }
        end(result);
        span.end();
      };
      let result: T;
      try {
        result = work();
      } catch (error) {
        close({ facts: {}, problem: folderErrorType(error) });
        throw error;
      }
      close(read(result));
      return result;
    });
  };

  return {
    folder(operation: FolderOperation, work: () => DatabaseFacts[]): DatabaseFacts[] {
      const name = `folder ${operation}`;
      const base = { "db.system.name": "sqlite", "db.operation.name": operation };
      const read = (databases: readonly DatabaseFacts[]): FolderResult => {
        const problems = databases.map(problemType).filter((type) => type !== undefined);
        const bytes = databases.reduce((sum, database) => sum + database.bytes, 0);
        return { facts: { "sqlite.folder.files": databases.length, "sqlite.folder.bytes": bytes, "sqlite.folder.problems": problems.length }, problem: problems[0] };
      };
      return observed(name, base, work, read, ({ facts, problem }) => {
        if (problem === undefined) return log.info(name, { ...base, ...facts });
        // The error has no message of the problem, because a message can hold a path
        log.error(`The work ${name} got a problem.`, new Error(`The work ${name} got the problem ${problem}.`), { ...base, ...facts, "error.type": problem });
      });
    },
    database(operation: FolderOperation, work: () => DatabaseFacts): DatabaseFacts {
      const base = { "db.system.name": "sqlite", "db.operation.name": operation };
      const from = performance.now();
      const read = (database: DatabaseFacts): FolderResult => {
        const counts = Object.values(database.rows);
        const rows = counts.reduce((sum, count) => sum + count, 0);
        return { facts: { "sqlite.database.bytes": database.bytes, "sqlite.database.tables": counts.length, "sqlite.database.rows": rows }, problem: problemType(database) };
      };
      return observed(`folder ${operation} database`, base, work, read, ({ problem }) => {
        duration().record((performance.now() - from) / 1000, problem === undefined ? base : { ...base, "error.type": problem });
      });
    },
    file(operation: FolderOperation, work: () => FileCopy): FileCopy {
      const base = { "db.system.name": "sqlite", "db.operation.name": operation };
      const from = performance.now();
      const read = (file: FileCopy): FolderResult => ({ facts: { "sqlite.file.bytes": file.bytes }, problem: problemType(file) });
      return observed(`folder ${operation} file`, base, work, read, ({ problem }) => {
        fileDuration().record((performance.now() - from) / 1000, problem === undefined ? base : { ...base, "error.type": problem });
      });
    },
  };
}

/**
 * The name of the histogram of the time of the work on one database file, in seconds. The work is a check, a
 * quarantine, a salvage, a recovery or a snapshot. Its count is the count of the work by its outcome, for example the count of recoveries.
 */
export const FILE_OPERATION_DURATION = "sqlite.file.operation.duration";

/** The options of `fileTelemetry`: the tracer, the meter provider and the logger provider. */
export type FileTelemetryOptions = CheckpointTelemetryOptions;

/**
 * This function gives the telemetry of the work on one database file, for the option `telemetry` of these functions:
 *
 * - `openCheckedEventLog`
 * - `checkIntegrity` and `checkIntegrityInBackground`
 * - `quarantine` and `openOrQuarantine`
 * - `salvageEventLog`
 * - `snapshot`
 *
 * - The work gets an INTERNAL span, a child of the active span. The name is `file check`, `file quarantine`,
 *   `file salvage`, `file recovery` or `file snapshot`. The attribute `sqlite.file.outcome` is the end of the work, for
 *   example `broken`. A salvage and a recovery have the counts `sqlite.salvage.kept` and `sqlite.salvage.lost`.
 * - Work that found a fault sets the status ERROR, with `error.type`. A recovery always has one: the cause that started it.
 *   Work that throws does the same.
 * - The work adds its time in seconds to the histogram `FILE_OPERATION_DURATION`, with `db.system.name`,
 *   `db.operation.name`, `sqlite.file.outcome` and `error.type`. Thus the count of the histogram for the operation
 *   `recovery` is the count of recoveries by outcome.
 * - The work emits one log record in the context of its span. The level is INFO, and ERROR for a fault.
 * - No span, metric or log record holds a path, the name of a file or the message of a problem.
 *
 * @param options - The tracer, the meter provider and the logger provider.
 */
export function fileTelemetry(options: FileTelemetryOptions = {}): FileTelemetry {
  const tracer = options.tracer ?? trace.getTracer(SQLITE_TRACER);
  const duration = histogram(options, FILE_OPERATION_DURATION, "The time of the work on one database file, for example a recovery.");
  const log = diagnostics(SQLITE_TRACER, options.loggerProvider === undefined ? {} : { provider: options.loggerProvider });

  /** This function starts the span of the work, and gives its context and the function that ends it. */
  const start = (operation: FileOperation): { readonly own: Context; end(outcome: FileOutcome | undefined, error?: unknown): void } => {
    const parent = context.active();
    const name = `file ${operation}`;
    const base = { "db.system.name": "sqlite", "db.operation.name": operation };
    const span = tracer.startSpan(name, { kind: SpanKind.INTERNAL, attributes: base }, parent);
    const own = trace.setSpan(parent, span);
    const from = performance.now();
    return {
      own,
      end(outcome: FileOutcome | undefined, error?: unknown): void {
        const problem = outcome === undefined ? folderErrorType(error) : outcome.problem;
        const point: Facts = { ...base, ...(outcome === undefined ? {} : { "sqlite.file.outcome": outcome.kind }), ...(problem === undefined ? {} : { "error.type": problem }) };
        const facts: Facts = { ...point, ...outcome?.facts };
        span.setAttributes(facts);
        if (problem !== undefined) span.setStatus({ code: SpanStatusCode.ERROR, message: problem });
        context.with(own, () => {
          duration().record((performance.now() - from) / 1000, point);
          if (problem === undefined) return log.info(name, facts);
          // The error has no message of the problem, because a message can hold a path
          log.error(`The work ${name} got a problem.`, new Error(`The work ${name} got the problem ${problem}.`), facts);
        });
        span.end();
      },
    };
  };

  return {
    run<T>(operation: FileOperation, work: () => T, read: (result: T) => FileOutcome): T {
      const { own, end } = start(operation);
      let result: T;
      try {
        result = context.with(own, work);
      } catch (error) {
        end(undefined, error);
        throw error;
      }
      end(read(result));
      return result;
    },
    async runAsync<T>(operation: FileOperation, work: () => Promise<T>, read: (result: T) => FileOutcome): Promise<T> {
      const { own, end } = start(operation);
      let result: T;
      try {
        result = await context.with(own, work);
      } catch (error) {
        end(undefined, error);
        throw error;
      }
      end(read(result));
      return result;
    },
  };
}

/** The attributes of a span or a log record. */
type Facts = Record<string, string | number | boolean>;

/** The facts of the end of the work on a folder or a database, and the `error.type` of its problem. */
interface FolderResult {
  readonly facts: Facts;
  readonly problem: string | undefined;
}
