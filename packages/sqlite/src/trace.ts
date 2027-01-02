/**
 * The trace of a connection: a span for each statement and for each transaction. This module has no import of
 * OpenTelemetry and no import of a module of Node.js. A `SqlTrace` opens the spans. The entry
 * `@mark1russell7/sqlite/otel` gives one on the API of OpenTelemetry.
 *
 * The facts of a statement come from its SQL text: the operation and the table. They do not hold a literal of the text or a
 * bound value.
 *
 * @packageDocumentation
 */

/** These are the facts of one statement, for the name and the attributes of its span. */
export interface StatementFacts {
  /** This text is the operation, for example `SELECT`, `CREATE TABLE`, `BEGIN IMMEDIATE` or `BATCH`. It is empty for a text with no statement. */
  readonly operation: string;
  /** This text is the table of the statement, for example `events` or `main.events`, or `undefined` when the text names none. */
  readonly collection: string | undefined;
  /** This text is the short name of the statement: the operation and the table, for example `SELECT events`. */
  readonly summary: string;
  /** This count is the number of statements of a text with more than one statement, else `undefined`. */
  readonly batchSize: number | undefined;
}

/** These are the facts of one transaction, for the name and the attributes of its span. */
export interface TransactionFacts {
  /** This text is the kind of the transaction: a write, a read, a synced write or a savepoint of the transaction in progress. */
  readonly kind: "write" | "read" | "synced" | "savepoint";
  /** This value is false for a dry run, which rolls back after the work. */
  readonly commit: boolean;
}

/** A statement span is the span of one statement. The connection ends it one time. */
export interface StatementSpan {
  /** This function ends the span, with the error of a statement that failed. */
  end(error?: unknown): void;
}

/**
 * These are the facts of one operation of the package with many statements. Examples are the prune of a log, the
 * redaction of an event and the restore of a salvage.
 */
export interface OperationFacts {
  /** This text is the operation, for example `prune`, `redact`, `restore` or `erase`. */
  readonly operation: string;
  /** This text is the table of the operation, for example `events`. It is empty for an operation on the whole file. */
  readonly collection: string;
}

/** An operation span is the span of one operation. The operation adds the facts of its result to it. */
export interface OperationSpan {
  /**
   * This function adds facts of the result of the operation, for example the count of removed events. A fact holds no
   * event body and no reason of a redaction.
   */
  set(facts: Readonly<Record<string, string | number | boolean>>): void;
}

/**
 * A trace opens the spans of a connection. `traceConnection` and the option `trace` of `openDatabase` give it to a
 * connection.
 */
export interface SqlTrace {
  /**
   * This function opens the span of one statement, or gives `undefined` when the statement gets no span. Keep the check
   * for `undefined` cheap: the connection calls this function for each statement. The function `facts` calculates the
   * facts only when the span needs them.
   */
  statement(facts: () => StatementFacts): StatementSpan | undefined;
  /**
   * This optional function tells if the trace can make a span at this time. The connection uses it one time at each
   * `prepare`. When it gives false, the statement keeps the methods of the driver, so a run of the statement has no cost
   * of the trace. Such a statement does not get a span at any time. A trace with no `live` function traces each statement.
   */
  live?(): boolean;
  /** This function does `work` in the span of one transaction, with the span active, and gives the result of the work. */
  transaction<T>(facts: TransactionFacts, work: () => T): T;
  /**
   * This optional function does `work` in the span of one operation, with the span active, and gives the result of the
   * work. The prune of a log and the redaction of an event use it. A trace with no `operation` function gives no span to
   * an operation, but its statements and transactions get their spans.
   */
  operation?<T>(facts: OperationFacts, work: (span: OperationSpan) => T): T;
}

/** The part of a connection that `traceConnection` changes. A `DatabaseSync` of `node:sqlite` has it. */
export interface TraceableConnection {
  exec(sql: string): unknown;
  prepare(sql: string): object;
}

/** The trace of each connection that `traceConnection` changed. The transactions read it. */
const traces = new WeakMap<object, SqlTrace>();

/** The methods of a prepared statement that give a span. */
const RUN_METHODS = ["run", "get", "all"] as const;

/** This function sets a method on one object. The method hides the method of the prototype. */
function define(target: object, name: PropertyKey, value: unknown): void {
  Object.defineProperty(target, name, { configurable: true, writable: true, enumerable: false, value });
}

/**
 * This function does one call of `method` on `target` in the span of a statement. With no span, it makes no closure:
 * the cost of a statement with no span is the check of the trace and the call.
 */
function inSpan(trace: SqlTrace, facts: () => StatementFacts, method: Method, target: object, values: unknown[]): unknown {
  const span = trace.statement(facts);
  if (span === undefined) return method.apply(target, values);
  let result: unknown;
  try {
    result = method.apply(target, values);
  } catch (error) {
    span.end(error);
    throw error;
  }
  span.end();
  return result;
}

/** A method of a connection or of a prepared statement. */
type Method = (...values: unknown[]) => unknown;

/** The part of an iterator that `iterate` gives. */
interface RowIterator {
  next(...values: unknown[]): IteratorResult<unknown>;
  return?(value?: unknown): IteratorResult<unknown>;
}

/**
 * This function gives an iterator of the rows that ends the span at the last row, at an error or at `return`. The
 * iterator keeps the prototype of the iterator of the driver, thus the helpers of `Iterator` stay.
 */
function spanIterator(rows: RowIterator, span: StatementSpan): RowIterator {
  let open = true;
  const close = (error?: unknown): void => {
    if (!open) return;
    open = false;
    span.end(error);
  };
  const wrapped = Object.create(Object.getPrototypeOf(rows) as object | null) as RowIterator & Iterable<unknown>;
  define(wrapped, "next", (...values: unknown[]): IteratorResult<unknown> => {
    let result: IteratorResult<unknown>;
    try {
      result = rows.next(...values);
    } catch (error) {
      close(error);
      throw error;
    }
    if (result.done === true) close();
    return result;
  });
  define(wrapped, "return", (value?: unknown): IteratorResult<unknown> => {
    close();
    return typeof rows.return === "function" ? rows.return(value) : { done: true, value };
  });
  define(wrapped, Symbol.iterator, function (this: unknown) {
    return this;
  });
  return wrapped;
}

/** This function gives a span to each run of a prepared statement. It changes the statement and gives it. */
function traceStatement<S extends object>(statement: S, sql: string, trace: SqlTrace): S {
  // A trace that can make no span now leaves the statement as it is: a run of it has no cost of the trace
  if (trace.live?.() === false) return statement;
  // The text that SQLite compiled is the first statement of the text. The rest of the text does not run.
  const source = (statement as { readonly sourceSQL?: unknown }).sourceSQL;
  const text = typeof source === "string" ? source : sql;
  let known: StatementFacts | undefined;
  const facts = (): StatementFacts => (known ??= { ...statementFacts(text), batchSize: undefined });
  const methods = statement as unknown as Record<string, Method | undefined>;
  for (const name of RUN_METHODS) {
    const method = methods[name];
    if (typeof method !== "function") continue;
    define(statement, name, (...values: unknown[]) => inSpan(trace, facts, method, statement, values));
  }
  const iterate = methods["iterate"];
  if (typeof iterate === "function") {
    define(statement, "iterate", (...values: unknown[]) => {
      const span = trace.statement(facts);
      if (span === undefined) return iterate.apply(statement, values);
      let rows: RowIterator;
      try {
        rows = iterate.apply(statement, values) as RowIterator;
      } catch (error) {
        span.end(error);
        throw error;
      }
      return spanIterator(rows, span);
    });
  }
  return statement;
}

/**
 * This function gives a span to each statement and each transaction of a connection. It changes the connection and
 * gives it. The option `trace` of `openDatabase` calls it.
 *
 * - Each run of a prepared statement (`run`, `get`, `all` and `iterate`) and each `exec` asks the trace for a span. The
 *   span of `iterate` ends at the last row, at an error or at `return`. An iteration that stops with no `return` keeps
 *   its span open.
 * - A `prepare` that fails gets the span of its statement, with the error.
 * - When the function `live` of the trace gives false at a `prepare`, the statement keeps the methods of the driver. It
 *   gets no span, also after the trace becomes live.
 * - Each transaction of this package (`transaction`, `readTransaction` and `syncedTransaction`) asks the trace for a
 *   span. The statements of the work are its children.
 * - A statement that does not go through `prepare` or `exec` gets no span, for example a statement of a tag store.
 *
 * @param db - The connection. A `DatabaseSync` of `node:sqlite` or an adapter of this package works.
 * @param trace - The trace that opens the spans.
 * @throws RangeError when the connection has a trace already.
 */
export function traceConnection<D extends TraceableConnection>(db: D, trace: SqlTrace): D {
  if (traces.has(db)) throw new RangeError("The connection has a trace already. Give a connection one trace only.");
  const prepare = db.prepare;
  const exec = db.exec;
  define(db, "prepare", (sql: string, ...rest: unknown[]) => {
    let statement: object;
    try {
      statement = (prepare as (...values: unknown[]) => object).call(db, sql, ...rest);
    } catch (error) {
      // A text that does not compile has no run, so the span of its statement ends here with the error
      if (trace.live?.() !== false) trace.statement(() => statementFacts(String(sql)))?.end(error);
      throw error;
    }
    return traceStatement(statement, sql, trace);
  });
  define(db, "exec", (...values: unknown[]) => inSpan(trace, () => statementFacts(String(values[0])), exec as Method, db, values));
  traces.set(db, trace);
  return db;
}

/**
 * This function does `work` in the span of a transaction when the connection has a trace. The kind of the span is a
 * savepoint when a call in a transaction in progress uses one.
 */
export function inTransactionSpan<T>(db: object, facts: TransactionFacts, work: () => T): T {
  const trace = traces.get(db);
  return trace === undefined ? work() : trace.transaction(facts, work);
}

/** The span of an operation on a connection with no trace: it keeps no fact. */
const NO_OPERATION_SPAN: OperationSpan = {
  set(): void {},
};

/** This function does `work` in the span of an operation when the trace of the connection has the function `operation`. */
export function inOperationSpan<T>(db: object, facts: OperationFacts, work: (span: OperationSpan) => T): T {
  const trace = traces.get(db);
  return trace?.operation === undefined ? work(NO_OPERATION_SPAN) : trace.operation(facts, work);
}

/** One token of a SQL text. A literal and a parameter have no text, so no fact can hold them. */
interface Token {
  readonly kind: "word" | "name" | "mark" | "literal";
  /** This text is a word in upper case, a quoted name as the text gives it, or one mark. */
  readonly text: string;
  /** This text is a word as the text gives it, for a name in a fact. */
  readonly raw?: string;
}

const WORD_START = /[A-Za-z_\u0080-￿]/;
const WORD_PART = /[A-Za-z0-9_$\u0080-￿]/;
const DIGIT = /[0-9]/;

/** This function gives the index after a quoted part that starts at `at`, with a doubled quote as a quote. */
function quotedEnd(sql: string, at: number, quote: string): number {
  let index = at + 1;
  while (index < sql.length) {
    if (sql.charAt(index) === quote) {
      if (sql.charAt(index + 1) !== quote) return index + 1;
      index += 2;
    } else index += 1;
  }
  return sql.length;
}

/** This function gives the tokens of a SQL text. It skips the spaces and the comments. */
function tokens(sql: string): Token[] {
  const out: Token[] = [];
  let at = 0;
  while (at < sql.length) {
    const char = sql.charAt(at);
    if (char === " " || char === "\t" || char === "\n" || char === "\r" || char === "\f") {
      at += 1;
    } else if (sql.startsWith("--", at)) {
      const end = sql.indexOf("\n", at + 2);
      at = end === -1 ? sql.length : end + 1;
    } else if (sql.startsWith("/*", at)) {
      const end = sql.indexOf("*/", at + 2);
      at = end === -1 ? sql.length : end + 2;
    } else if (char === "'") {
      at = quotedEnd(sql, at, "'");
      out.push({ kind: "literal", text: "" });
    } else if (char === '"' || char === "`") {
      const end = quotedEnd(sql, at, char);
      out.push({ kind: "name", text: sql.slice(at, end) });
      at = end;
    } else if (char === "[") {
      const end = sql.indexOf("]", at + 1);
      const stop = end === -1 ? sql.length : end + 1;
      out.push({ kind: "name", text: sql.slice(at, stop) });
      at = stop;
    } else if (DIGIT.test(char) || (char === "." && DIGIT.test(sql.charAt(at + 1)))) {
      at += 1;
      while (at < sql.length && (WORD_PART.test(sql.charAt(at)) || sql.charAt(at) === ".")) at += 1;
      out.push({ kind: "literal", text: "" });
    } else if (char === "?" || char === ":" || char === "@" || char === "$") {
      // A parameter: ?, ?NNN, :name, @name or $name
      at += 1;
      while (at < sql.length && WORD_PART.test(sql.charAt(at))) at += 1;
      out.push({ kind: "literal", text: "" });
    } else if (WORD_START.test(char)) {
      const start = at;
      while (at < sql.length && WORD_PART.test(sql.charAt(at))) at += 1;
      const word = sql.slice(start, at);
      // A blob literal is X'...'
      if ((word === "x" || word === "X") && sql.charAt(at) === "'") {
        at = quotedEnd(sql, at, "'");
        out.push({ kind: "literal", text: "" });
      } else out.push({ kind: "word", text: word.toUpperCase(), raw: word });
    } else {
      out.push({ kind: "mark", text: char });
      at += 1;
    }
  }
  return out;
}

/** A name in quotes that needs no quotes: letters, digits and underscores. */
const PLAIN_QUOTED = /^(?:"([A-Za-z_][A-Za-z0-9_]*)"|`([A-Za-z_][A-Za-z0-9_]*)`|\[([A-Za-z_][A-Za-z0-9_]*)\])$/;

/**
 * This function gives the text of a name token as the SQL text has it. A plain name loses its quotes, so `"events"` and
 * `events` give one name for a span and a metric.
 */
function nameText(token: Token): string {
  if (token.raw !== undefined) return token.raw;
  const plain = PLAIN_QUOTED.exec(token.text);
  return plain === null ? token.text : (plain[1] ?? plain[2] ?? plain[3] ?? token.text);
}

/** This function gives the statements of a list of tokens. A `;` in parentheses, a `CASE` or a trigger body does not end one. */
function statementsOf(all: readonly Token[]): Token[][] {
  const out: Token[][] = [];
  let current: Token[] = [];
  let depth = 0;
  for (const token of all) {
    if (token.kind === "mark" && token.text === ";" && depth === 0) {
      if (current.length > 0) out.push(current);
      current = [];
      continue;
    }
    if (token.kind === "mark" && token.text === "(") depth += 1;
    else if (token.kind === "mark" && token.text === ")") depth = Math.max(0, depth - 1);
    else if (token.kind === "word" && token.text === "CASE") depth += 1;
    else if (token.kind === "word" && token.text === "BEGIN" && isTrigger(current)) depth += 1;
    else if (token.kind === "word" && token.text === "END" && current.length > 0) depth = Math.max(0, depth - 1);
    current.push(token);
  }
  if (current.length > 0) out.push(current);
  return out;
}

/** This function tells if a statement so far is a `CREATE TRIGGER`. */
function isTrigger(statement: readonly Token[]): boolean {
  if (statement[0]?.text !== "CREATE") return false;
  return statement.slice(1, 4).some((token) => token.kind === "word" && token.text === "TRIGGER");
}

/** This function gives the name at `at`, with its schema when a `.` follows, or `undefined` when no name is there. */
function nameAt(statement: readonly Token[], at: number): string | undefined {
  const first = statement[at];
  if (first === undefined || (first.kind !== "word" && first.kind !== "name")) return undefined;
  const dot = statement[at + 1];
  const second = statement[at + 2];
  if (dot?.kind === "mark" && dot.text === "." && second !== undefined && (second.kind === "word" || second.kind === "name")) {
    return `${nameText(first)}.${nameText(second)}`;
  }
  return nameText(first);
}

/** This function gives the index of the first keyword of `words` at depth 0 from `from`, or -1. */
function keywordAt(statement: readonly Token[], words: readonly string[], from: number): number {
  let depth = 0;
  for (let index = from; index < statement.length; index++) {
    const token = statement[index]!;
    if (token.kind === "mark" && token.text === "(") depth += 1;
    else if (token.kind === "mark" && token.text === ")") depth -= 1;
    else if (depth === 0 && token.kind === "word" && words.includes(token.text)) return index;
  }
  return -1;
}

/**
 * This function gives the name after a keyword at depth 0, or `undefined`. The `FROM` of the operator `IS DISTINCT FROM`
 * is not the `FROM` of a statement, so the search continues after it. The list of columns is not empty, so a `FROM` of a
 * statement does not come directly after the word `DISTINCT`.
 */
function nameAfter(statement: readonly Token[], words: readonly string[], from: number): string | undefined {
  let at = keywordAt(statement, words, from);
  while (at > 0 && statement[at]?.text === "FROM" && statement[at - 1]?.kind === "word" && statement[at - 1]?.text === "DISTINCT") at = keywordAt(statement, words, at + 1);
  return at === -1 ? undefined : nameAt(statement, at + 1);
}

/** This function gives the index after the words `IF NOT EXISTS` or `IF EXISTS` at `at`. */
function skipIfExists(statement: readonly Token[], at: number): number {
  if (statement[at]?.text !== "IF") return at;
  let index = at + 1;
  if (statement[index]?.text === "NOT") index += 1;
  return statement[index]?.text === "EXISTS" ? index + 1 : at;
}

const DML = ["SELECT", "INSERT", "REPLACE", "UPDATE", "DELETE", "VALUES"];
const OBJECTS = ["TABLE", "INDEX", "VIEW", "TRIGGER"];
const CONFLICTS = ["ROLLBACK", "ABORT", "REPLACE", "FAIL", "IGNORE"];

/** This function gives the operation and the table of one statement. */
function factsOfStatement(statement: readonly Token[]): { readonly operation: string; readonly collection: string | undefined; readonly summary: string } {
  const head = statement[0];
  if (head === undefined || head.kind !== "word") return { operation: "", collection: undefined, summary: "" };
  let at = 0;
  let verb = head.text;
  if (verb === "WITH") {
    at = keywordAt(statement, DML, 1);
    if (at === -1) return { operation: "WITH", collection: undefined, summary: "WITH" };
    verb = statement[at]!.text;
  }
  let operation = verb;
  let collection: string | undefined;
  let extra: string | undefined;
  switch (verb) {
    case "SELECT":
      collection = nameAfter(statement, ["FROM"], at + 1);
      break;
    case "INSERT":
    case "REPLACE":
      collection = nameAfter(statement, ["INTO"], at + 1);
      break;
    case "DELETE":
      collection = nameAfter(statement, ["FROM"], at + 1);
      break;
    case "UPDATE": {
      let index = at + 1;
      if (statement[index]?.text === "OR" && CONFLICTS.includes(statement[index + 1]?.text ?? "")) index += 2;
      collection = nameAt(statement, index);
      break;
    }
    case "CREATE":
    case "DROP":
    case "ALTER": {
      const kindAt = keywordAt(statement, OBJECTS, at + 1);
      if (kindAt === -1) break;
      const kind = statement[kindAt]!.text;
      const virtual = statement.slice(at + 1, kindAt).some((token) => token.text === "VIRTUAL");
      operation = `${verb} ${virtual ? "VIRTUAL " : ""}${kind}`;
      collection =
        kind === "INDEX" || kind === "TRIGGER"
          ? verb === "CREATE"
            ? nameAfter(statement, ["ON"], kindAt + 1)
            : undefined
          : nameAt(statement, skipIfExists(statement, kindAt + 1));
      break;
    }
    case "BEGIN": {
      const mode = statement[at + 1]?.text;
      if (mode === "DEFERRED" || mode === "IMMEDIATE" || mode === "EXCLUSIVE") operation = `BEGIN ${mode}`;
      break;
    }
    case "ROLLBACK": {
      if (keywordAt(statement, ["TO"], at + 1) !== -1) operation = "ROLLBACK TO";
      break;
    }
    case "PRAGMA": {
      const name = nameAt(statement, at + 1);
      // The name of a pragma, without its schema: the value after it can be a literal, thus it is not a fact
      if (name !== undefined) extra = name.slice(name.lastIndexOf(".") + 1);
      break;
    }
    default:
      break;
  }
  const target = collection ?? extra;
  return { operation, collection, summary: target === undefined ? operation : `${operation} ${target}` };
}

/**
 * This function gives the facts of a SQL text: its operation, its table and its short name. A text with more than one
 * statement is a batch. The facts do not hold a literal of the text or a parameter.
 *
 * @param sql - The SQL text.
 */
export function statementFacts(sql: string): StatementFacts {
  const statements = statementsOf(tokens(sql));
  if (statements.length > 1) return { operation: "BATCH", collection: undefined, summary: "BATCH", batchSize: statements.length };
  return { ...factsOfStatement(statements[0] ?? []), batchSize: undefined };
}
