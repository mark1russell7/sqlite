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
 * - A round on request can also start the log again. After a full copy, the next write starts the log at its first page.
 *   SQLite syncs the new header on the thread of that write. With the start in the worker, that sync is off the main thread.
 *
 * @packageDocumentation
 */
import { Worker, type ResourceLimits } from "node:worker_threads";
import type { Checkpointed } from "./checkpoint.ts";
import { SQLITE_WARNING } from "./warning.ts";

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
 * The start of a log in a round: a small write of the worker after a full copy of the log.
 *
 * The value `started` is true when the write of the worker started the log again, with the sync of its new header. It is
 * false when a page waited for a copy, when a different connection had the write lock, or when a reader had the log. Then
 * a later write starts the log. The time `ms` is the time of the write and its sync.
 */
export interface LogStart {
  readonly started: boolean;
  readonly ms: number;
}

/** The result of the checkpoint of one file in a round, and the start of its log when the round asked for it. */
export interface CheckpointedFile extends Checkpointed {
  readonly logStart?: LogStart | undefined;
}

/**
 * The outcome of the checkpoint of one file in one round. The path is the path of the file in the data of the worker, with
 * `/` between the folders. The file is the name of the file, with no folder. The time `ms` is the time of the checkpoint.
 *
 * - `copied`: the checkpoint ended. `log` is the count of pages in the log, and `checkpointed` is the count of pages
 *   that are in the database file. When a different connection stopped the copy before its end, `busy` is true. The
 *   value `logStart` is there only when the request asked for the start of the log. The counts are from before that start.
 * - `fault`: the checkpoint failed with the message.
 */
export type CheckpointOutcome =
  | {
      readonly kind: "copied";
      readonly path: string;
      readonly file: string;
      readonly ms: number;
      readonly busy: boolean;
      readonly log: number;
      readonly checkpointed: number;
      readonly logStart?: LogStart | undefined;
    }
  | { readonly kind: "fault"; readonly path: string; readonly file: string; readonly ms: number; readonly message: string };

/** A request to the worker: a pause of the rounds of the timer, the end of the pause, or one round on request. */
export type CheckpointRequest =
  | { readonly kind: "pause"; readonly id: number }
  | { readonly kind: "resume" }
  | { readonly kind: "round"; readonly id: number; readonly startLog?: boolean | undefined };

/** The reply of the worker to a request with an id: the start of the pause, or the outcomes of the round. */
export type CheckpointReply =
  | { readonly kind: "paused"; readonly id: number }
  | { readonly kind: "round-end"; readonly id: number; readonly outcomes: readonly CheckpointOutcome[] };

/** The data of the worker: the files, the folders and the limits of the notes. */
export interface CheckpointData {
  /** The paths of the database files. */
  readonly files: readonly string[];
  /** The paths of the folders. Each `.sqlite` file of a folder is a database file too. */
  readonly folders: readonly string[];
  readonly everyMs: number;
  readonly behindPages: number;
  readonly slowMs: number;
}

/** The ports of one round of checkpoints: the checkpoint of one file, the file system, the clock and the notes. */
export interface CheckpointPorts {
  /** This function does the checkpoint of one file. With `startLog`, it also starts the log again after a full copy. */
  checkpoint(path: string, startLog?: boolean): CheckpointedFile;
  exists(path: string): boolean;
  list(folder: string): readonly string[];
  now(): number;
  note(note: CheckpointNote): void;
}

/** The state of the worker from one round to the next: the files that are behind, and the last fault of each file. */
export interface CheckpointState {
  readonly behind: Set<string>;
  readonly faults: Map<string, string>;
}

/**
 * This function does one round of checkpoints. It skips a file with no WAL file, thus it makes no file that a store removed.
 * Each note comes at a change only: a file that becomes behind, a file that catches up, a new fault and a slow checkpoint.
 * The function gives the outcome of each checkpoint of the round. With `startLog`, each outcome has the start of the log.
 *
 * The worker has the text of this function. Thus the function uses only its arguments.
 */
export function checkpointRound(data: CheckpointData, ports: CheckpointPorts, state: CheckpointState, startLog = false): CheckpointOutcome[] {
  const nameOf = (path: string): string => path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
  const files = [...data.files];
  for (const folder of data.folders) {
    let names: readonly string[] = [];
    try {
      names = ports.list(folder);
    } catch {
      // A folder that is not there has no file.
    }
    for (const name of names) if (name.endsWith(".sqlite")) files.push(`${folder}/${name}`);
  }
  const outcomes: CheckpointOutcome[] = [];
  for (const path of files) {
    if (!ports.exists(`${path}-wal`)) continue;
    const file = nameOf(path);
    const from = ports.now();
    let result: CheckpointedFile;
    try {
      result = ports.checkpoint(path, startLog);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (state.faults.get(path) !== message) ports.note({ kind: "fault", file, message });
      state.faults.set(path, message);
      outcomes.push({ kind: "fault", path, file, ms: ports.now() - from, message });
      continue;
    }
    state.faults.delete(path);
    const logStart = result.logStart;
    const ms = ports.now() - from - (logStart?.ms ?? 0);
    if (ms >= data.slowMs) ports.note({ kind: "slow", file, ms });
    if (result.log >= data.behindPages) {
      if (!state.behind.has(path)) ports.note({ kind: "behind", file, pages: result.log, checkpointed: result.checkpointed });
      state.behind.add(path);
    } else if (state.behind.delete(path)) ports.note({ kind: "caught-up", file, pages: result.log });
    outcomes.push({ kind: "copied", path, file, ms, busy: result.busy, log: result.log, checkpointed: result.checkpointed, ...(logStart === undefined ? {} : { logStart }) });
  }
  return outcomes;
}

/** The constructor of a connection: `DatabaseSync` of `node:sqlite`, or `Database` in a newer Node. */
export type OpenConnection = new (path: string) => { exec(sql: string): void; prepare(sql: string): { get(): unknown }; close(): void };

/**
 * This function starts the log of a connection again with a write that changes nothing: it sets `user_version` to its
 * value. Use it after a checkpoint that copied each page. SQLite then writes a new header of the log, and syncs it. The
 * setting `NORMAL` gives that one sync, and no second sync at the commit, because the write has no data to keep.
 *
 * SQLite holds the write lock until the header is on the disk. Without that order, a power cut can put old pages of the log
 * over newer pages of the database. Thus a write of a different connection waits in this time.
 *
 * The salt of the log, from `logSalt`, changes at each start. It shows if this write started the log. The connection
 * does not wait for a lock: with the lock at a different connection, the result is `started: false`.
 *
 * The worker has the text of this function. Thus the function uses only its arguments.
 */
export function startLogOf(db: InstanceType<OpenConnection>, logSalt: () => number | undefined): LogStart {
  const from = performance.now();
  db.exec("PRAGMA synchronous = NORMAL");
  try {
    db.exec("BEGIN IMMEDIATE");
  } catch (error) {
    // The primary result code 5 is SQLITE_BUSY: a different connection has the write lock.
    if ((Number((error as { errcode?: unknown }).errcode) & 0xff) !== 5) throw error;
    return { started: false, ms: performance.now() - from };
  }
  // With the write lock, no different connection changes the salt or the version.
  const before = logSalt();
  const row = (db.prepare("PRAGMA user_version").get() ?? {}) as { user_version?: unknown };
  db.exec(`PRAGMA user_version = ${String(Number(row.user_version ?? 0))}`);
  db.exec("COMMIT");
  return { started: logSalt() !== before, ms: performance.now() - from };
}

/**
 * This function does one passive checkpoint on a new connection, and then it closes the connection. A connection for each
 * checkpoint holds no file open between two rounds. Thus a store can remove a file between two rounds. The connection
 * does not wait for a lock, and it has a small page cache.
 *
 * With `logSalt`, the function also starts the log again when the checkpoint copied each page. A log with a page that waits
 * gets no write, because the write does not start such a log.
 *
 * The worker has the text of this function. Thus the function uses only its arguments and `startLogOf`.
 */
export function passiveCheckpoint(Open: OpenConnection, path: string, logSalt?: (path: string) => number | undefined): CheckpointedFile {
  const db = new Open(path);
  try {
    db.exec("PRAGMA busy_timeout = 0");
    db.exec("PRAGMA cache_size = -64");
    const row = (db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get() ?? {}) as { busy?: unknown; log?: unknown; checkpointed?: unknown };
    const result: Checkpointed = { busy: Number(row.busy ?? 0) !== 0, log: Number(row.log ?? -1), checkpointed: Number(row.checkpointed ?? -1) };
    if (logSalt === undefined) return result;
    const full = !result.busy && result.log >= 0 && result.log === result.checkpointed;
    return { ...result, logStart: full ? startLogOf(db, () => logSalt(path)) : { started: false, ms: 0 } };
  } finally {
    db.close();
  }
}

/** The file functions that `logSaltOf` uses: `openSync`, `readSync` and `closeSync` of `node:fs`. */
export interface LogFileReads {
  openSync(path: string, flags: "r"): number;
  readSync(file: number, bytes: Uint8Array, offset: number, length: number, position: number): number;
  closeSync(file: number): void;
}

/**
 * This function gives the salt of the log of a database file: the first salt, at byte 16 of the header of the WAL file.
 * SQLite changes it at each start of the log. An empty WAL file gives `undefined`.
 *
 * The checkpoint sequence number at byte 12 does not show a start, because each connection counts it alone. The first
 * start of a new connection always writes 1.
 *
 * The worker has the text of this function. Thus the function uses only its arguments.
 */
export function logSaltOf(fs: LogFileReads, path: string): number | undefined {
  const bytes = new Uint8Array(4);
  const file = fs.openSync(`${path}-wal`, "r");
  try {
    return fs.readSync(file, bytes, 0, 4, 16) === 4 ? new DataView(bytes.buffer).getUint32(0) : undefined;
  } finally {
    fs.closeSync(file);
  }
}

/** The ports of the body of the worker: the ports of a round, the message of its start, and the requests and replies. */
export interface CheckpointWorkerPorts extends CheckpointPorts {
  ready(): void;
  /** This function gives each request of the caller to `receive`. */
  listen(receive: (request: CheckpointRequest) => void): void;
  reply(reply: CheckpointReply): void;
}

/**
 * This function is the body of the worker. It does a round at each `everyMs` out of a pause, and it tells the caller
 * that it started. A round is synchronous. Thus no round is in progress when the worker replies to a pause.
 *
 * The worker has the text of this function. Thus the function uses only its arguments and `checkpointRound`.
 */
export function checkpointWorker(data: CheckpointData, ports: CheckpointWorkerPorts): void {
  const state: CheckpointState = { behind: new Set(), faults: new Map() };
  let paused = false;
  const round = (): void => {
    if (!paused) checkpointRound(data, ports, state);
    setTimeout(round, data.everyMs);
  };
  setTimeout(round, data.everyMs);
  ports.listen((request) => {
    if (request.kind === "pause") {
      paused = true;
      ports.reply({ kind: "paused", id: request.id });
    } else if (request.kind === "resume") paused = false;
    else ports.reply({ kind: "round-end", id: request.id, outcomes: checkpointRound(data, ports, state, request.startLog) });
  });
  ports.ready();
}

/**
 * This function gives the source of the worker: the functions of this module that the worker uses, as one JavaScript module.
 * The script starts each function by its name in this build, thus a bundle that changes a name gives a good script too.
 * The filter of the experimental warning is a copy of `isSqliteWarning`, and it goes on before the import of `node:sqlite`.
 */
export function checkpointSource(): string {
  return [
    'import * as fs from "node:fs";',
    'import { parentPort, workerData } from "node:worker_threads";',
    "const emitWarning = process.emitWarning;",
    "process.emitWarning = function (warning, ...rest) {",
    "  const first = rest[0];",
    '  const kind = typeof first === "string" ? first : typeof first === "object" && first !== null ? first.type : warning instanceof Error ? warning.name : undefined;',
    '  const text = typeof warning === "string" ? warning : warning.message;',
    `  if (kind === "ExperimentalWarning" && String(text).startsWith(${JSON.stringify(SQLITE_WARNING)})) return;`,
    "  emitWarning.call(process, warning, ...rest);",
    "};",
    'const sqlite = await import("node:sqlite");',
    'const Open = typeof sqlite.Database === "function" ? sqlite.Database : sqlite.DatabaseSync;',
    ...[checkpointRound, startLogOf, passiveCheckpoint, logSaltOf, checkpointWorker].map((part) => part.toString()),
    `${checkpointWorker.name}(workerData, {`,
    `  checkpoint: (path, startLog) => ${passiveCheckpoint.name}(Open, path, startLog ? (of) => ${logSaltOf.name}(fs, of) : undefined),`,
    "  exists: (path) => fs.existsSync(path),",
    "  list: (folder) => fs.readdirSync(folder),",
    "  now: () => performance.now(),",
    "  note: (note) => parentPort.postMessage(note),",
    '  ready: () => parentPort.postMessage({ kind: "ready" }),',
    '  listen: (receive) => parentPort.on("message", receive),',
    "  reply: (reply) => parentPort.postMessage(reply),",
    "});",
    "",
  ].join("\n");
}

/** The options of `startCheckpointWorker`: the files, the folders, the limits of the notes and the receivers. */
export interface CheckpointWorkerOptions {
  /** The paths of the database files. A file with no WAL file gets no checkpoint. */
  readonly files: readonly string[];
  /** The paths of the folders. Each `.sqlite` file of a folder at each round is a database file too. */
  readonly folders?: readonly string[] | undefined;
  /** This value is the time in milliseconds between two rounds. The default is `CHECKPOINT_EVERY_MS`. */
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
}

/** The options of one round on request. */
export interface CheckpointRoundOptions {
  /**
   * With `true`, the worker also starts each log again when the round copied all of it. The next write of the main thread then
   * syncs no header of the log. The default is `false`.
   */
  readonly startLog?: boolean | undefined;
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
   * Each pause needs one `resume`. The promise rejects when the worker ended.
   */
  pause(): Promise<void>;
  /** This function ends one pause. After the last `resume`, the rounds of the timer start again. */
  resume(): void;
  /**
   * This function does one round on request, also in a pause. Its promise gives the outcome of each file with a WAL file. A round
   * in progress ends first. The promise rejects when the worker ended.
   *
   * With `startLog`, the worker holds the write lock for the time of the sync of the new header. A write of the main thread in
   * that time waits for the lock, and it stops the event loop. Thus keep the writes until the promise resolves.
   */
  round(options?: CheckpointRoundOptions): Promise<readonly CheckpointOutcome[]>;
}

/** This function gives a whole number of 1 or more, or throws a `RangeError` with the name of the option. */
function positive(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 1) throw new RangeError(`The option ${name} must be a whole number of 1 or more, not ${String(value)}.`);
  return value;
}

/**
 * This function starts a worker thread that does a passive checkpoint of each WAL file at each round. The worker does not
 * keep the process alive, and it gets no environment and no flag of the process. Its output goes nowhere.
 *
 * Turn the automatic checkpoint of each connection to the files off after `ready`, with `setAutocheckpoint(db, 0)`. When
 * `onEnd` comes, turn it on again with `DEFAULT_AUTOCHECKPOINT_PAGES`. Otherwise the WAL files grow with no limit.
 *
 * @param options - The files, the folders, the limits of the notes, the memory limits and the receivers.
 */
export function startCheckpointWorker(options: CheckpointWorkerOptions): CheckpointWorker {
  const data: CheckpointData = {
    files: options.files.map((path) => path.replaceAll("\\", "/")),
    folders: (options.folders ?? []).map((path) => path.replaceAll("\\", "/")),
    everyMs: positive("everyMs", options.everyMs ?? CHECKPOINT_EVERY_MS),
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
  worker.unref();
  let stopping: Promise<void> | undefined;
  // The requests that wait for a reply, by their id. The end of the worker rejects each of them.
  const waiting = new Map<number, { readonly resolve: (reply: CheckpointReply) => void; readonly reject: (error: unknown) => void }>();
  let ended: Error | undefined;
  const ready = new Promise<void>((resolve, reject) => {
    worker.on("message", (message: CheckpointNote | CheckpointReply | { readonly kind: "ready" }) => {
      if (message.kind === "ready") resolve();
      else if (message.kind === "paused" || message.kind === "round-end") {
        waiting.get(message.id)?.resolve(message);
        waiting.delete(message.id);
      } else options.onNote(message);
    });
    worker.once("error", reject);
    worker.once("exit", () => reject(new Error("The worker of checkpoints ended before its start.")));
  });
  // A rejected ready with no reader does not stop the process.
  ready.catch(() => undefined);
  // An `error` event with no listener stops the process. A worker that ends with no stop gives `onEnd` one time.
  const end = (error: unknown): void => {
    if (ended !== undefined) return;
    ended = new Error("The worker of checkpoints ended.", error === undefined ? {} : { cause: error });
    for (const request of waiting.values()) request.reject(ended);
    waiting.clear();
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
    send(request(id));
    // A worker that did not start gives no reply.
    ready.catch((error: unknown) => {
      waiting.get(id)?.reject(error);
      waiting.delete(id);
    });
    return reply;
  };
  let pauses = 0;
  let pausing: Promise<void> | undefined;
  return {
    ready,
    stop: () => {
      stopping ??= worker.terminate().then(() => undefined);
      return stopping;
    },
    pause: () => {
      pauses += 1;
      pausing ??= ask((id) => ({ kind: "pause", id })).then(() => undefined);
      return pausing;
    },
    resume: () => {
      if (pauses === 0) return;
      pauses -= 1;
      if (pauses > 0) return;
      pausing = undefined;
      send({ kind: "resume" });
    },
    round: ({ startLog = false } = {}) => ask((id) => ({ kind: "round", id, startLog })).then((reply) => (reply.kind === "round-end" ? reply.outcomes : [])),
  };
}
