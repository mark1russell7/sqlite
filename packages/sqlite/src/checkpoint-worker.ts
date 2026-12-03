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
  checkpoint(path: string): Checkpointed;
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
 *
 * The worker has the text of this function. Thus the function uses only its arguments.
 */
export function checkpointRound(data: CheckpointData, ports: CheckpointPorts, state: CheckpointState): void {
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
  for (const path of files) {
    if (!ports.exists(`${path}-wal`)) continue;
    const file = nameOf(path);
    const from = ports.now();
    let result: Checkpointed;
    try {
      result = ports.checkpoint(path);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (state.faults.get(path) !== message) ports.note({ kind: "fault", file, message });
      state.faults.set(path, message);
      continue;
    }
    state.faults.delete(path);
    const ms = ports.now() - from;
    if (ms >= data.slowMs) ports.note({ kind: "slow", file, ms });
    if (result.log >= data.behindPages) {
      if (!state.behind.has(path)) ports.note({ kind: "behind", file, pages: result.log, checkpointed: result.checkpointed });
      state.behind.add(path);
    } else if (state.behind.delete(path)) ports.note({ kind: "caught-up", file, pages: result.log });
  }
}

/** The constructor of a connection: `DatabaseSync` of `node:sqlite`, or `Database` in a newer Node. */
export type OpenConnection = new (path: string) => { exec(sql: string): void; prepare(sql: string): { get(): unknown }; close(): void };

/**
 * This function does one passive checkpoint on a new connection, and then it closes the connection. A connection for each
 * checkpoint holds no file open between two rounds. Thus a store can remove a file between two rounds. The connection
 * does not wait for a lock, and it has a small page cache.
 *
 * The worker has the text of this function. Thus the function uses only its arguments.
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

/** The ports of the body of the worker: the ports of a round, and the message of its start. */
export interface CheckpointWorkerPorts extends CheckpointPorts {
  ready(): void;
}

/**
 * This function is the body of the worker. It does a round at each `everyMs`, and it tells the caller that it started.
 *
 * The worker has the text of this function. Thus the function uses only its arguments and `checkpointRound`.
 */
export function checkpointWorker(data: CheckpointData, ports: CheckpointWorkerPorts): void {
  const state: CheckpointState = { behind: new Set(), faults: new Map() };
  const round = (): void => {
    checkpointRound(data, ports, state);
    setTimeout(round, data.everyMs);
  };
  setTimeout(round, data.everyMs);
  ports.ready();
}

/**
 * This function gives the source of the worker: the functions of this module that the worker uses, as one JavaScript module.
 * The script starts each function by its name in this build, thus a bundle that changes a name gives a good script too.
 * The filter of the experimental warning is a copy of `isSqliteWarning`, and it goes on before the import of `node:sqlite`.
 */
export function checkpointSource(): string {
  return [
    'import { existsSync, readdirSync } from "node:fs";',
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
    ...[checkpointRound, passiveCheckpoint, checkpointWorker].map((part) => part.toString()),
    `${checkpointWorker.name}(workerData, {`,
    `  checkpoint: (path) => ${passiveCheckpoint.name}(Open, path),`,
    "  exists: (path) => existsSync(path),",
    "  list: (folder) => readdirSync(folder),",
    "  now: () => performance.now(),",
    "  note: (note) => parentPort.postMessage(note),",
    '  ready: () => parentPort.postMessage({ kind: "ready" }),',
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

/** A running worker of checkpoints. */
export interface CheckpointWorker {
  /** This promise resolves when the worker started its timer. It rejects when the worker did not start. */
  readonly ready: Promise<void>;
  /**
   * This function ends the worker with `terminate()`. A caller that stops does not wait for the promise: a checkpoint in
   * progress ends first, and then the thread ends. A second call gives the same promise.
   */
  stop(): Promise<void>;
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
  const ready = new Promise<void>((resolve, reject) => {
    worker.on("message", (message: CheckpointNote | { readonly kind: "ready" }) => {
      if (message.kind === "ready") resolve();
      else options.onNote(message);
    });
    worker.once("error", reject);
    worker.once("exit", () => reject(new Error("The worker of checkpoints ended before its start.")));
  });
  // A rejected ready with no reader does not stop the process.
  ready.catch(() => undefined);
  // An `error` event with no listener stops the process. A worker that ends with no stop gives `onEnd` one time.
  let ended = false;
  const end = (error: unknown): void => {
    if (ended || stopping !== undefined) return;
    ended = true;
    options.onEnd?.(error);
  };
  worker.on("error", (error) => end(error));
  worker.on("exit", () => end(undefined));
  return {
    ready,
    stop: () => {
      stopping ??= worker.terminate().then(() => undefined);
      return stopping;
    },
  };
}
