/**
 * The checkpoints of WAL files in a worker thread. `node:sqlite` is synchronous. A checkpoint copies the pages of the WAL
 * file into the database file, and it syncs that file. On a slow disk, an automatic checkpoint at a commit of the main
 * thread thus holds the event loop for seconds.
 *
 * - The worker opens its own connection to each file at each round, and it does `PRAGMA wal_checkpoint(PASSIVE)`. A passive
 *   checkpoint does not wait for a lock, and the writes of the main thread continue in its time.
 * - The caller then turns the automatic checkpoint of its own connections off, with `setAutocheckpoint(db, 0)`. When the
 *   worker ends with no stop, the caller turns it on again with `DEFAULT_AUTOCHECKPOINT_PAGES`.
 * - A WAL file with `WAL_BEHIND_PAGES` pages or more gives one note. A checkpoint of `SLOW_CHECKPOINT_MS` or more gives one note.
 * - The stop ends the worker with `terminate()`, and it does not wait for a checkpoint. SQLite keeps the file good when a
 *   checkpoint stops in its time.
 * - A pause stops the rounds of the timer. The function `round` does one round when the caller asks. Thus a step of the
 *   caller that must not share the disk with a copy and its sync has no checkpoint in its time.
 * - After a full copy, the next write starts the log again at its first page. SQLite syncs the new header of the log on
 *   the thread of that write. The function `startLog` does that write on the connection of the worker. Thus the main
 *   thread does not hold the event loop for the sync.
 *
 * @packageDocumentation
 */
import { Worker, type ResourceLimits } from "node:worker_threads";
import type { Checkpointed } from "./checkpoint.ts";
import { WARNING_FILTER } from "./warning-source.ts";

/** This number is the time in milliseconds between two rounds of checkpoints of the worker, when the options give none. */
export const CHECKPOINT_EVERY_MS = 5000;

/** This number is the count of pages of a WAL file that gives a note: 64 MiB with pages of 4 KiB. */
export const WAL_BEHIND_PAGES = 16_384;

/** This number is the time in milliseconds of one checkpoint that gives a note. */
export const SLOW_CHECKPOINT_MS = 5000;

/** This number is the default of the pragma `wal_autocheckpoint` of SQLite, in pages. */
export const DEFAULT_AUTOCHECKPOINT_PAGES = 1000;

/**
 * A checkpoint note tells a change of the checkpoints of one file. The file is the name of the file, with no folder.
 *
 * - `behind`: the WAL file has `WAL_BEHIND_PAGES` pages or more after a checkpoint.
 * - `caught-up`: the WAL file of a file that was behind has fewer pages again.
 * - `slow`: one checkpoint took the time `slowMs` or more.
 * - `fault`: a checkpoint failed. The same fault of the same file gives no second note.
 */
export type CheckpointNote =
  | { readonly kind: "behind"; readonly file: string; readonly pages: number; readonly checkpointed: number }
  | { readonly kind: "caught-up"; readonly file: string; readonly pages: number }
  | { readonly kind: "slow"; readonly file: string; readonly ms: number }
  | { readonly kind: "fault"; readonly file: string; readonly message: string };

/**
 * The outcome of the checkpoint of one file in one round. The path is the path of the file in the data of the worker, with
 * `/` between the folders. The file is the name of the file, with no folder. The time `ms` is the time of the checkpoint,
 * and `at` is its start in milliseconds since the epoch. A worker with no port `at` leaves the start out.
 *
 * - `copied`: the checkpoint ended. `log` is the count of pages in the log, and `checkpointed` is the count of pages
 *   that are in the database file. When a different connection stopped the copy before its end, `busy` is true.
 * - `fault`: the checkpoint failed with the message. `errcode` is the extended result code when SQLite gave the error.
 */
export type CheckpointOutcome =
  | {
      readonly kind: "copied";
      readonly path: string;
      readonly file: string;
      readonly ms: number;
      readonly at?: number;
      readonly busy: boolean;
      readonly log: number;
      readonly checkpointed: number;
    }
  | { readonly kind: "fault"; readonly path: string; readonly file: string; readonly ms: number; readonly at?: number; readonly message: string; readonly errcode?: number };

/**
 * The result of a log start on one connection. The counts come from the passive checkpoint before the write.
 *
 * - `started`: the copy of the log was full, and one small write started the log again. `log` is the count of pages
 *   that the log had before the write.
 * - `held`: the copy of the log was full, but a read transaction of a different connection held a part of the log. Thus
 *   the write added one page to the log and did not start it again.
 * - `busy`: a different connection held a lock. The connection did not wait and did not write.
 * - `pending`: the log has pages that are not in the database file. A write then adds to the log and does not start it
 *   again, thus the connection did not write.
 */
export type LogStart =
  | { readonly kind: "started"; readonly log: number }
  | { readonly kind: "held"; readonly log: number }
  | { readonly kind: "busy" }
  | { readonly kind: "pending"; readonly log: number; readonly checkpointed: number };

/**
 * The outcome of the log start of one file. The path, the file, the time `ms` and the start `at` are as in
 * `CheckpointOutcome`. A `fault` is a log start that failed with the message.
 */
export type LogStartOutcome =
  | (LogStart & { readonly path: string; readonly file: string; readonly ms: number; readonly at?: number })
  | { readonly kind: "fault"; readonly path: string; readonly file: string; readonly ms: number; readonly at?: number; readonly message: string; readonly errcode?: number };

/** A request to the worker: a pause of the timer rounds, the end of the pause, a round on request, or a log start. */
export type CheckpointRequest =
  | { readonly kind: "pause"; readonly id: number }
  | { readonly kind: "resume" }
  | { readonly kind: "round"; readonly id: number }
  | { readonly kind: "start-log"; readonly id: number };

/** The reply of the worker to a request with an id: the pause start, or the outcomes of a round or a log start. */
export type CheckpointReply =
  | { readonly kind: "paused"; readonly id: number }
  | { readonly kind: "round-end"; readonly id: number; readonly outcomes: readonly CheckpointOutcome[] }
  | { readonly kind: "log-started"; readonly id: number; readonly outcomes: readonly LogStartOutcome[] };

/** The data of the worker: the files, the folders and the limits of the notes. */
export interface CheckpointData {
  /** The paths of the database files. */
  readonly files: readonly string[];
  /** The paths of the folders. Each file of a folder with a `<name>-wal` file next to it is a database file too. */
  readonly folders: readonly string[];
  readonly everyMs: number;
  readonly behindPages: number;
  readonly slowMs: number;
}

/** The ports of one round of checkpoints: the checkpoint of one file, the file system, the clock and the notes. */
export interface CheckpointPorts {
  checkpoint(path: string): Checkpointed;
  exists(path: string): boolean;
  list(folder: string): readonly string[];
  now(): number;
  /** This optional function gives the time in milliseconds since the epoch, for the start of each outcome. */
  at?(): number;
  note(note: CheckpointNote): void;
}

/** The state of the worker from one round to the next: the files that are behind, and the last fault of each file. */
export interface CheckpointState {
  readonly behind: Set<string>;
  readonly faults: Map<string, string>;
}

/**
 * This function gives each database file of a round that has a WAL file. These are the files of the data, and each file
 * of each folder that has a `<name>-wal` file next to it. The end of the name of a database has no effect. A path that
 * the data gives two times comes one time. A folder that is not there has no file. The file is the name of the file, with no folder.
 *
 * The worker has the text of this function. Refer to `checkpointSource` for the rules of such a function.
 */
export function checkpointFiles(data: CheckpointData, ports: Pick<CheckpointPorts, "exists" | "list">): { readonly path: string; readonly file: string }[] {
  const paths = new Set(data.files);
  for (const folder of data.folders) {
    let names: readonly string[] = [];
    try {
      names = ports.list(folder);
    } catch {
      // A folder that is not there has no file.
    }
    const there = new Set(names);
    for (const name of names) if (there.has(`${name}-wal`)) paths.add(`${folder}/${name}`);
  }
  // SQLite makes an empty database for a path with no file, and then it removes the WAL file with its commits.
  return [...paths]
    .filter((path) => ports.exists(path) && ports.exists(`${path}-wal`))
    .map((path) => ({ path, file: path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1) }));
}

/** The start of the work on one file, for its outcome. It is empty when the ports have no clock of the epoch. */
interface OutcomeStart {
  readonly at?: number;
}

/** The outcome of a file with a fault. It is an outcome of a round and of a log start. */
type FaultOutcome = Extract<CheckpointOutcome, { readonly kind: "fault" }>;

/**
 * This function gives the outcome of a file with a fault.
 *
 * The worker has the text of this function. Refer to `checkpointSource` for the rules of such a function.
 */
function faultOutcome(path: string, file: string, ms: number, start: OutcomeStart, error: unknown): FaultOutcome {
  const message = error instanceof Error ? error.message : String(error);
  const code = typeof error === "object" && error !== null ? (error as { errcode?: unknown }).errcode : undefined;
  const fault: FaultOutcome = { kind: "fault", path, file, ms, message };
  return Object.assign(fault, start, typeof code === "number" ? { errcode: code } : {});
}

/**
 * This function does one round of checkpoints. It skips a file with no WAL file, and a WAL file with no
 * database file. Thus it makes no file that a store removed, and it keeps the commits of a WAL file for a recovery.
 * Each note comes at a change only: a file that becomes behind, a file that catches up, a new fault and a slow checkpoint.
 * The function gives the outcome of each checkpoint of the round.
 *
 * The worker has the text of this function. Refer to `checkpointSource` for the rules of such a function.
 */
export function checkpointRound(data: CheckpointData, ports: CheckpointPorts, state: CheckpointState): CheckpointOutcome[] {
  const outcomes: CheckpointOutcome[] = [];
  for (const { path, file } of checkpointFiles(data, ports)) {
    const start = ports.at === undefined ? {} : { at: ports.at() };
    const from = ports.now();
    let result: Checkpointed;
    try {
      result = ports.checkpoint(path);
    } catch (error) {
      const fault = faultOutcome(path, file, ports.now() - from, start, error);
      if (state.faults.get(path) !== fault.message) ports.note({ kind: "fault", file, message: fault.message });
      state.faults.set(path, fault.message);
      outcomes.push(fault);
      continue;
    }
    state.faults.delete(path);
    const ms = ports.now() - from;
    if (ms >= data.slowMs) ports.note({ kind: "slow", file, ms });
    if (result.log >= data.behindPages) {
      if (!state.behind.has(path)) ports.note({ kind: "behind", file, pages: result.log, checkpointed: result.checkpointed });
      state.behind.add(path);
    } else if (state.behind.delete(path)) ports.note({ kind: "caught-up", file, pages: result.log });
    const copied: CheckpointOutcome = { kind: "copied", path, file, ms, busy: result.busy, log: result.log, checkpointed: result.checkpointed };
    outcomes.push(Object.assign(copied, start));
  }
  return outcomes;
}

/** The constructor of a connection: `DatabaseSync` of `node:sqlite`, or `Database` in a newer Node. */
export type OpenConnection = new (path: string) => { exec(sql: string): void; prepare(sql: string): { get(): unknown }; close(): void };

/**
 * This function does one passive checkpoint on a new connection, and then it closes the connection. A connection for each
 * checkpoint holds no file open between two rounds. Thus a store can remove a file between two rounds. The connection
 * does not wait for a lock, and it has a small page cache.
 *
 * The worker has the text of this function. Refer to `checkpointSource` for the rules of such a function.
 */
export function passiveCheckpoint(Open: OpenConnection, path: string): Checkpointed {
  const db = new Open(path);
  try {
    db.exec("PRAGMA busy_timeout = 0");
    db.exec("PRAGMA cache_size = -64");
    const row = (db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get() ?? {}) as { busy?: unknown; log?: unknown; checkpointed?: unknown };
    return { busy: Number(row.busy ?? 0) !== 0, log: Number(row.log ?? -1), checkpointed: Number(row.checkpointed ?? -1) };
  } finally {
    db.close();
  }
}

/**
 * This function tells if an error is a lock of a different connection.
 *
 * The worker has the text of this function. Refer to `checkpointSource` for the rules of such a function.
 */
function isBusy(error: unknown): boolean {
  const code = typeof error === "object" && error !== null ? Number((error as { errcode?: unknown }).errcode) : Number.NaN;
  // SQLITE_BUSY is 5 and SQLITE_LOCKED is 6. The extended codes keep the primary code in the low byte.
  return (code & 0xff) === 5 || (code & 0xff) === 6;
}

/**
 * This function starts the log of a file again on a new connection, and then it closes the connection. First it does a
 * passive checkpoint. When the copy is full, it sets `user_version` to its own value in a `BEGIN IMMEDIATE` transaction.
 * SQLite writes the page also for the same value, and that write starts the log at its first page. The thread of the
 * connection then does the sync of the new header of the log.
 *
 * Each start of the log adds 1 to the first salt of the header of the log. The function `salt` reads that salt, or gives
 * `undefined` for a log with no header. When the salt is the same after the write, the result is `held`.
 *
 * The connection does not wait for a lock. A lock of a different connection gives `busy`, and the function does not
 * write. The write changes no value, thus a migration of a different connection keeps its version.
 *
 * The worker has the text of this function. Refer to `checkpointSource` for the rules of such a function.
 */
export function passiveLogStart(Open: OpenConnection, path: string, salt: (path: string) => number | undefined): LogStart {
  const db = new Open(path);
  try {
    db.exec("PRAGMA busy_timeout = 0");
    db.exec("PRAGMA cache_size = -64");
    const row = (db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get() ?? {}) as { busy?: unknown; log?: unknown; checkpointed?: unknown };
    const log = Number(row.log ?? -1);
    const checkpointed = Number(row.checkpointed ?? -1);
    if (Number(row.busy ?? 0) !== 0) return { kind: "busy" };
    // A file that is not in WAL mode gives -1. A log with pages to copy does not start again at a write.
    if (log < 0 || log !== checkpointed) return { kind: "pending", log, checkpointed };
    try {
      db.exec("BEGIN IMMEDIATE");
    } catch (error) {
      if (isBusy(error)) return { kind: "busy" };
      throw error;
    }
    // With the write lock, no different connection starts the log between the two reads of the salt.
    let before: number | undefined;
    try {
      before = salt(path);
      const version = Number((db.prepare("PRAGMA user_version").get() as { user_version?: unknown } | undefined)?.user_version ?? 0);
      db.exec(`PRAGMA user_version = ${String(Math.trunc(version))}`);
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // SQLite rolls back by itself after some faults. Then no transaction is open.
      }
      if (isBusy(error)) return { kind: "busy" };
      throw error;
    }
    const after = salt(path);
    return before !== undefined && after === before ? { kind: "held", log } : { kind: "started", log };
  } finally {
    db.close();
  }
}

/**
 * This function does the log start of each file with a WAL file, and gives the outcome of each. A fault of one file does not
 * stop the log start of the next file.
 *
 * The worker has the text of this function. Refer to `checkpointSource` for the rules of such a function.
 */
export function logStartRound(data: CheckpointData, ports: Pick<CheckpointWorkerPorts, "at" | "exists" | "list" | "now" | "startLog">): LogStartOutcome[] {
  const outcomes: LogStartOutcome[] = [];
  for (const { path, file } of checkpointFiles(data, ports)) {
    const start = ports.at === undefined ? {} : { at: ports.at() };
    const from = ports.now();
    try {
      const result = ports.startLog(path);
      outcomes.push(Object.assign({}, result, { path, file, ms: ports.now() - from }, start));
    } catch (error) {
      outcomes.push(faultOutcome(path, file, ports.now() - from, start, error));
    }
  }
  return outcomes;
}

/** The ports of the body of the worker: the ports of a round, the message of its start, and the requests and replies. */
export interface CheckpointWorkerPorts extends CheckpointPorts {
  ready(): void;
  /** This function gives each request of the caller to `receive`. */
  listen(receive: (request: CheckpointRequest) => void): void;
  reply(reply: CheckpointReply): void;
  /** This function starts the log of one file again, on a connection of the worker. */
  startLog(path: string): LogStart;
}

/** The state of the timer of the worker. */
interface TimerState {
  paused: boolean;
}

/**
 * This function does one round of the timer, and starts the timer of the next round.
 *
 * The worker has the text of this function. Refer to `checkpointSource` for the rules of such a function.
 */
function timerRound(data: CheckpointData, ports: CheckpointWorkerPorts, state: CheckpointState, timer: TimerState): void {
  if (!timer.paused) checkpointRound(data, ports, state);
  setTimeout(timerRound, data.everyMs, data, ports, state, timer);
}

/**
 * This function is the body of the worker. It does a round at each `everyMs` out of a pause, and it tells the caller
 * that it started. A round is synchronous. Thus no round is in progress when the worker replies to a pause.
 *
 * The worker has the text of this function. Refer to `checkpointSource` for the rules of such a function.
 */
export function checkpointWorker(data: CheckpointData, ports: CheckpointWorkerPorts): void {
  const state: CheckpointState = { behind: new Set(), faults: new Map() };
  const timer: TimerState = { paused: false };
  setTimeout(timerRound, data.everyMs, data, ports, state, timer);
  ports.listen((request) => {
    if (request.kind === "pause") {
      timer.paused = true;
      ports.reply({ kind: "paused", id: request.id });
    } else if (request.kind === "resume") timer.paused = false;
    else if (request.kind === "start-log") ports.reply({ kind: "log-started", id: request.id, outcomes: logStartRound(data, ports) });
    else ports.reply({ kind: "round-end", id: request.id, outcomes: checkpointRound(data, ports, state) });
  });
  ports.ready();
}

/** This function gives the name of a function in its text. With `keepNames`, the property `name` is the name before the bundle. */
function nameIn(part: { toString(): string; readonly name: string }): string {
  return /^function\s+([^\s(]+)/.exec(part.toString())?.[1] ?? part.name;
}

/**
 * This function gives the source of the worker: the functions of this module that the worker uses, as one JavaScript module.
 * The script starts each function by the name in its text, thus a bundle that changes a name gives a good script too.
 * The filter of the experimental warning goes on before the load of `node:sqlite`.
 *
 * A bundler can put a call of its own helper into a function, and the worker does not have that helper. Thus the text of
 * each of these functions obeys two rules. It gives no name to a function in it, because `keepNames` adds a helper there.
 * It has no spread in an object, because an old target adds a helper there. A test makes such a bundle and starts it. An
 * option that adds a helper at a different place does not work, for example the code of a coverage tool.
 *
 * The source has no `await` at its top level. On Node.js 22.13, a `terminate()` at the end of the evaluation of such a
 * module can stop the whole process with a fault of V8.
 */
export function checkpointSource(): string {
  return [
    'import { closeSync, existsSync, openSync, readdirSync, readSync } from "node:fs";',
    'import { pathToFileURL } from "node:url";',
    'import { parentPort, workerData } from "node:worker_threads";',
    WARNING_FILTER,
    'const sqlite = process.getBuiltinModule("node:sqlite");',
    'const Open = typeof sqlite.Database === "function" ? sqlite.Database : sqlite.DatabaseSync;',
    // The mode rw opens a file and never makes one. An older Node.js takes a URI as the name of a file, thus it gets the path.
    'const [major, minor] = process.versions.node.split(".").map(Number);',
    "const takesUri = major > 23 || (major === 23 && minor >= 10) || (major === 22 && minor >= 15);",
    "const OpenThere = function (path) {",
    "  if (!takesUri) return new Open(path);",
    "  const url = pathToFileURL(path);",
    // SQLite refuses a host in a URI. The path of a network share has its host after four slashes.
    '  return new Open(`file://${url.host === "" ? "" : `//${url.host}`}${url.pathname}?mode=rw`);',
    "};",
    // The first salt of the header of a WAL file: 4 bytes at the offset 16, big-endian.
    "const walSalt = (path) => {",
    "  let fd;",
    "  try {",
    '    fd = openSync(`${path}-wal`, "r");',
    "    const bytes = Buffer.alloc(4);",
    "    return readSync(fd, bytes, 0, 4, 16) === 4 ? bytes.readUInt32BE(0) : undefined;",
    "  } catch {",
    "    return undefined;",
    "  } finally {",
    "    if (fd !== undefined) closeSync(fd);",
    "  }",
    "};",
    ...[checkpointFiles, faultOutcome, checkpointRound, passiveCheckpoint, isBusy, passiveLogStart, logStartRound, timerRound, checkpointWorker].map((part) => part.toString()),
    `${nameIn(checkpointWorker)}(workerData, {`,
    `  checkpoint: (path) => ${nameIn(passiveCheckpoint)}(OpenThere, path),`,
    "  exists: (path) => existsSync(path),",
    "  list: (folder) => readdirSync(folder),",
    "  now: () => performance.now(),",
    "  at: () => Date.now(),",
    "  note: (note) => parentPort.postMessage(note),",
    '  ready: () => parentPort.postMessage({ kind: "ready" }),',
    '  listen: (receive) => parentPort.on("message", receive),',
    "  reply: (reply) => parentPort.postMessage(reply),",
    `  startLog: (path) => ${nameIn(passiveLogStart)}(OpenThere, path, walSalt),`,
    "});",
    "",
  ].join("\n");
}

/** The kinds of the requests of the caller that get telemetry: a pause, a round on request and a log start. */
export type CheckpointRequestKind = "pause" | "round" | "start-log";

/** The telemetry of one request of the caller. The worker ends it one time. */
export interface CheckpointRequestTelemetry {
  /**
   * This function ends the telemetry with the outcomes of the request, or with the error of a request that failed. A
   * pause has no outcome of a file.
   */
  end(outcomes: readonly (CheckpointOutcome | LogStartOutcome)[], error?: unknown): void;
}

/**
 * The telemetry of the requests of the caller. This module has no import of OpenTelemetry. The function `checkpointTelemetry`
 * of the entry `@mark1russell7/sqlite/otel` gives one with spans, a duration metric and a log record.
 *
 * The thread of the worker has no SDK, so it makes no span. The outcome of each file has its start and its time. The
 * telemetry makes the span of the work on that file from them, in the span of the request.
 */
export interface CheckpointTelemetry {
  /** This function starts the telemetry of one request, in the context of the caller. */
  request(kind: CheckpointRequestKind): CheckpointRequestTelemetry;
}

/** The options of `startCheckpointWorker`: the files, the folders, the limits of the notes and the receivers. */
export interface CheckpointWorkerOptions {
  /** The paths of the database files. A file with no WAL file gets no checkpoint. */
  readonly files: readonly string[];
  /** The paths of the folders. At each round, each file of a folder with a `<name>-wal` file next to it is a database file too. */
  readonly folders?: readonly string[] | undefined;
  /** This value is the time in milliseconds between two rounds, up to 2147483647. The default is `CHECKPOINT_EVERY_MS`. */
  readonly everyMs?: number | undefined;
  /** This value is the count of pages of a WAL file that gives a note. The default is `WAL_BEHIND_PAGES`. */
  readonly behindPages?: number | undefined;
  /** This value is the time in milliseconds of one checkpoint that gives a note. The default is `SLOW_CHECKPOINT_MS`. */
  readonly slowMs?: number | undefined;
  /** These values are the memory limits of the worker thread. The default is the limits of Node. */
  readonly resourceLimits?: ResourceLimits | undefined;
  /** This function gets each note of the worker. */
  readonly onNote: (note: CheckpointNote) => void;
  /** This function gets the end of a worker that `stop()` did not end: its fault, or `undefined` for an exit. */
  readonly onEnd?: ((error: unknown) => void) | undefined;
  /** This value gives telemetry to each `pause`, each `round` and each `startLog`. The default is no telemetry. */
  readonly telemetry?: CheckpointTelemetry | undefined;
}

/** A running worker of checkpoints. */
export interface CheckpointWorker {
  /** This promise resolves when the worker started its timer. It rejects when the worker did not start. */
  readonly ready: Promise<void>;
  /**
   * This function ends the worker with `terminate()`. A caller that stops does not wait for the promise: a checkpoint in
   * progress ends first, and then the thread ends. A second call gives the same promise.
   */
  stop(): Promise<void>;
  /**
   * This function stops the rounds of the timer. Its promise resolves when no round runs: a round in progress ends first.
   * Each pause needs one `resume`. The promise rejects after a `stop` or the end of the worker, also when an earlier pause
   * is open.
   */
  pause(): Promise<void>;
  /** This function ends one pause. After the last `resume`, the rounds of the timer start again. */
  resume(): void;
  /**
   * This function does one round on request, also in a pause. Its promise gives the outcome of each file with a WAL file. A round
   * in progress ends first. The promise rejects when the worker ended.
   */
  round(): Promise<readonly CheckpointOutcome[]>;
  /**
   * This function starts the log of each file with a WAL file again, on the connection of the worker, also in a pause.
   * The worker first copies the log with a passive checkpoint. Only when the copy is full does it write. Then the next
   * write of the caller does not start the log. Thus it does not sync the header of the log on the thread of the caller.
   *
   * Use it after a full copy and before the next write. An example is after a `round` with `checkpointed` equal to `log`.
   * The worker does not wait for a lock. A lock of a different connection gives the outcome `busy`. Then the next write of
   * the caller starts the log. The promise rejects when the worker ended.
   */
  startLog(): Promise<readonly LogStartOutcome[]>;
}

/** This function gives a whole number of 1 or more, or throws a `RangeError` with the name of the option. */
function positive(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 1) throw new RangeError(`The option ${name} must be a whole number of 1 or more, not ${String(value)}.`);
  return value;
}

/** The longest time of a timer of Node.js in milliseconds. A longer time gives a timer of 1 ms. */
const LONGEST_TIMER_MS = 2_147_483_647;

/** This function gives the time between two rounds, or throws a `RangeError` for a time that no timer can have. */
function timerMs(value: number): number {
  if (positive("everyMs", value) > LONGEST_TIMER_MS) throw new RangeError(`The option everyMs must be ${String(LONGEST_TIMER_MS)} or less, not ${String(value)}.`);
  return value;
}

/** This function gives a path with `/` as its separator. Only on Windows is `\\` a separator: on a different system, it is a part of a name. */
function withSlashes(path: string): string {
  return process.platform === "win32" ? path.replaceAll("\\", "/") : path;
}

/**
 * This function starts a worker thread that does a passive checkpoint of each WAL file at each round. The worker keeps the
 * process alive only until `ready` and while a request or a stop waits. It gets no environment and no flag of the process. Its output goes nowhere.
 *
 * Turn the automatic checkpoint of each connection to the files off after `ready`, with `setAutocheckpoint(db, 0)`. When
 * `onEnd` comes, turn it on again with `DEFAULT_AUTOCHECKPOINT_PAGES`. Otherwise the WAL files grow with no limit.
 *
 * @param options - The files, the folders, the limits of the notes, the memory limits and the receivers.
 */
export function startCheckpointWorker(options: CheckpointWorkerOptions): CheckpointWorker {
  const data: CheckpointData = {
    files: options.files.map(withSlashes),
    folders: (options.folders ?? []).map(withSlashes),
    everyMs: timerMs(options.everyMs ?? CHECKPOINT_EVERY_MS),
    behindPages: positive("behindPages", options.behindPages ?? WAL_BEHIND_PAGES),
    slowMs: positive("slowMs", options.slowMs ?? SLOW_CHECKPOINT_MS),
  };
  const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(checkpointSource())}`), {
    workerData: data,
    env: {},
    execArgv: [],
    stdout: true,
    stderr: true,
    ...(options.resourceLimits === undefined ? {} : { resourceLimits: options.resourceLimits }),
  });
  let stopping: Promise<void> | undefined;
  // The requests that wait for a reply, by their id. The end of the worker rejects each of them.
  const waiting = new Map<number, { readonly resolve: (reply: CheckpointReply) => void; readonly reject: (error: unknown) => void }>();
  let ended: Error | undefined;
  let pauses = 0;
  /** The reply of the open pause. The end of the worker clears it, because an ended worker holds no pause. */
  let pausing: Promise<void> | undefined;
  const ready = new Promise<void>((resolve, reject) => {
    worker.on("message", (message: CheckpointNote | CheckpointReply | { readonly kind: "ready" }) => {
      if (message.kind === "ready") resolve();
      else if (message.kind === "paused" || message.kind === "round-end" || message.kind === "log-started") {
        waiting.get(message.id)?.resolve(message);
        waiting.delete(message.id);
        hold();
      } else options.onNote(message);
    });
    worker.once("error", reject);
    worker.once("exit", () => reject(new Error("The worker of checkpoints ended before its start.")));
  });
  let starting = true;
  /** This function lets the process end, or keeps it while the start or a request waits. Each listener must be there before. */
  const hold = (): void => {
    if (starting || waiting.size > 0) worker.ref();
    else worker.unref();
  };
  // A rejected ready with no reader does not stop the process.
  const started = (): void => {
    starting = false;
    hold();
  };
  ready.then(started, started);
  // An `error` event with no listener stops the process. A worker that ends with no stop gives `onEnd` one time.
  const end = (error: unknown): void => {
    if (ended !== undefined) return;
    ended = new Error("The worker of checkpoints ended.", error === undefined ? {} : { cause: error });
    for (const request of waiting.values()) request.reject(ended);
    waiting.clear();
    pausing = undefined;
    if (stopping === undefined) options.onEnd?.(error);
  };
  worker.on("error", (error) => end(error));
  worker.on("exit", () => end(undefined));
  // Each request goes after the start, in the order of the calls.
  const send = (request: CheckpointRequest): void => {
    void ready.then(
      () => {
        if (ended === undefined) worker.postMessage(request);
      },
      () => undefined,
    );
  };
  let nextId = 1;
  const ask = (request: (id: number) => CheckpointRequest): Promise<CheckpointReply> => {
    if (ended !== undefined) return Promise.reject(ended);
    const id = nextId++;
    const reply = new Promise<CheckpointReply>((resolve, reject) => waiting.set(id, { resolve, reject }));
    hold();
    send(request(id));
    // A worker that did not start gives no reply.
    ready.catch((error: unknown) => {
      waiting.get(id)?.reject(error);
      waiting.delete(id);
    });
    return reply;
  };
  // The telemetry of a request starts at the call, thus its span is a child of the span of the caller.
  const observed = <T extends readonly (CheckpointOutcome | LogStartOutcome)[]>(kind: CheckpointRequestKind, request: () => Promise<T>): Promise<T> => {
    const telemetry = options.telemetry?.request(kind);
    if (telemetry === undefined) return request();
    return request().then(
      (outcomes) => {
        telemetry.end(outcomes);
        return outcomes;
      },
      (error: unknown) => {
        telemetry.end([], error);
        throw error;
      },
    );
  };
  return {
    ready,
    stop: () => {
      stopping ??= worker.terminate().then(() => undefined);
      return stopping;
    },
    pause: () => {
      const held = (): Promise<void> => {
        // After a stop, the thread can still run for a moment. An earlier pause then gives no hold to a new caller.
        if (stopping !== undefined) return Promise.reject(ended ?? new Error("The worker of checkpoints ended: the caller stopped it."));
        pauses += 1;
        pausing ??= ask((id) => ({ kind: "pause", id })).then(() => undefined);
        return pausing;
      };
      return observed("pause", () => held().then(() => [])).then(() => undefined);
    },
    resume: () => {
      if (pauses === 0) return;
      pauses -= 1;
      if (pauses > 0) return;
      pausing = undefined;
      send({ kind: "resume" });
    },
    round: () => observed("round", () => ask((id) => ({ kind: "round", id })).then((reply) => (reply.kind === "round-end" ? reply.outcomes : []))),
    startLog: () => observed("start-log", () => ask((id) => ({ kind: "start-log", id })).then((reply) => (reply.kind === "log-started" ? reply.outcomes : []))),
  };
}
