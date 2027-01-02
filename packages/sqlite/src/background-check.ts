/**
 * The integrity check of a file in a worker thread or in a child process. The check reads the whole file, so on a large
 * file it takes many seconds. In a worker or a child, the event loop of the caller continues during the check.
 *
 * @packageDocumentation
 */
import { spawn, type ChildProcess } from "node:child_process";
import { setPriority } from "node:os";
import { Worker } from "node:worker_threads";
import { checkOutcome, integrityOfError, integrityOfLines, integritySql, type Integrity, type IntegrityOptions } from "./recovery.ts";
import { WARNING_FILTER } from "./warning-source.ts";

/** The places of a check in the background: a worker thread of this process, or a child process. */
export const CHECK_ISOLATIONS = ["thread", "process"] as const;

/** The place of a check in the background. */
export type CheckIsolation = (typeof CHECK_ISOLATIONS)[number];

/** The lowest priority of a process. A higher nice value gives less processor time. */
export const LOWEST_PRIORITY = 19;

/** The options of `checkIntegrityInBackground`: the kind of check, the limit of problems, the telemetry, a busy timeout, a signal and the place. */
export interface BackgroundCheckOptions extends IntegrityOptions {
  /**
   * This value is the place of the check. The default is `thread`. With `process`, an abort stops the child at once,
   * also in the middle of a pragma. Then the exit of the caller does not wait for the check.
   */
  readonly isolation?: CheckIsolation | undefined;
  /**
   * This value is the nice value of the child process, from -20 to 19. The default is `LOWEST_PRIORITY`. Only the
   * isolation `process` reads it. With most schedulers of Linux, the priority of the disk reads follows the nice value.
   */
  readonly priority?: number | undefined;
  /** This value is the time in milliseconds that the read waits for the lock of a different connection. The default is 5000. */
  readonly busyTimeoutMs?: number | undefined;
  /** This signal stops the check. Its abort stops the worker, and the promise rejects with the reason of the signal. */
  readonly signal?: AbortSignal | undefined;
}

/** The message of the worker: the lines of the pragma, or the fields of the error that it got. */
type WorkerResult =
  | { readonly kind: "lines"; readonly lines: readonly string[] }
  | { readonly kind: "error"; readonly message: string; readonly code: unknown; readonly errcode: unknown; readonly errstr: unknown };

/** The data that the worker or the child gets. */
export interface WorkerInput {
  readonly path: string;
  readonly sql: string;
  readonly busyTimeoutMs: number;
}

/**
 * The body of the script of the worker and of the child. Each prologue gives `input` and `send`. The script needs no
 * file next to this module, so it operates from the source, from the build and from a bundle. The filter of the
 * experimental warning goes on before the load of `node:sqlite`, because the worker and the child have their own
 * `process`. The script has no `await` at its top level, as `checkpointSource`.
 */
const CHECK_BODY = `${WARNING_FILTER}
let db;
try {
  const sqlite = process.getBuiltinModule("node:sqlite");
  const Database = typeof sqlite.Database === "function" ? sqlite.Database : sqlite.DatabaseSync;
  db = new Database(input.path, { readOnly: true });
  db.exec("PRAGMA busy_timeout = " + String(input.busyTimeoutMs));
  const rows = db.prepare(input.sql).all();
  send({ kind: "lines", lines: rows.map((row) => String(Object.values(row)[0])) });
} catch (error) {
  const fields = typeof error === "object" && error !== null ? error : {};
  send({ kind: "error", message: String(fields.message ?? error), code: fields.code, errcode: fields.errcode, errstr: fields.errstr });
} finally {
  try {
    if (db !== undefined) db.close();
  } catch {}
}
`;

/** The script of the worker. A `data:` URL is always an ES module, also when the process has `--input-type`. */
const WORKER_SCRIPT = `import { parentPort, workerData } from "node:worker_threads";
const input = workerData;
const send = (result) => parentPort.postMessage(result);
${CHECK_BODY}`;

/** The name of the environment variable that gives the input of the check to the child, as JSON. */
const CHILD_INPUT = "SQLITE_CHECK_INPUT";

/** The time in milliseconds between two looks of the child at its parent. */
export const PARENT_WATCH_EVERY = 1000;

/**
 * The script of the watch thread of the child. The thread operates while the main thread of the child is in the pragma.
 * When the parent is gone, the thread stops the whole child. On Linux, the stop of a parent by a signal does not
 * stop its child. With no watch, that child continues its read of the whole file.
 */
const PARENT_WATCH = `const parent = Number(process.env.SQLITE_CHECK_PARENT);
setInterval(() => {
  let alive = process.ppid === parent;
  if (alive) {
    try {
      process.kill(parent, 0);
    } catch (error) {
      alive = error.code === "EPERM";
    }
  }
  if (!alive) process.kill(process.pid, "SIGKILL");
}, ${String(PARENT_WATCH_EVERY)});`;

/** The number of the pipe of the result in the child. The standard output is not for the result, because a preload can write to it. */
const RESULT_PIPE = 3;

/** The script of the child. It starts the watch of its parent, and writes the result as one JSON text to its own pipe. */
const CHILD_SCRIPT = `import { writeFileSync } from "node:fs";
import { Worker } from "node:worker_threads";
new Worker(${JSON.stringify(PARENT_WATCH)}, { eval: true }).unref();
const input = JSON.parse(process.env.${CHILD_INPUT});
const send = (result) => writeFileSync(${String(RESULT_PIPE)}, JSON.stringify(result));
${CHECK_BODY}`;

/** The command of the child of a check: the arguments of `node` and the environment. */
export interface ChildCommand {
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
}

/**
 * This function gives the command of the child of a check, for the process with the id `parent`. The child does not get
 * `NODE_OPTIONS`. A preload of the caller, for example an agent of a monitor, can stop the check.
 */
export function childCommand(input: WorkerInput, parent: number): ChildCommand {
  const { NODE_OPTIONS: _options, ...env } = process.env;
  return {
    args: ["--input-type=module", "--eval", CHILD_SCRIPT],
    env: { ...env, [CHILD_INPUT]: JSON.stringify(input), SQLITE_CHECK_PARENT: String(parent) },
  };
}

/** The `data:` URL of the script of the worker. */
const WORKER_URL = new URL(`data:text/javascript,${encodeURIComponent(WORKER_SCRIPT)}`);

/**
 * This function does the integrity check of SQLite on a file in a worker thread or in a child process. The worker or
 * the child opens its own read-only connection, and the event loop of the caller continues. The result is the result
 * of `checkIntegrity`.
 *
 * - A file that is not a database gives a problem, not an error. A different error rejects the promise, for example a
 *   path with no file.
 * - With WAL, the check does not stop the writers of the file. It examines the commits before its start.
 * - The WAL file grows during the check, because a checkpoint does not go past the start of a reader.
 * - An abort stops the worker. SQLite does not stop in the middle of a pragma, so the thread ends at the end of
 *   the pragma. Until then, an exit of the process waits for the thread.
 * - With the isolation `process`, an abort stops the child at once. The system then frees the read locks of the child.
 *   When the caller is gone, also after a stop by a signal, the child stops itself in `PARENT_WATCH_EVERY` or a little more.
 *   The child has the nice value `priority`, so it takes the processor only when the caller does not.
 *
 * @param path - The path of the database file. A database with no file has no path for the worker.
 * @param options - The kind of check, the limit of problems, the busy timeout, the signal, the place and the priority.
 */
export function checkIntegrityInBackground(path: string, options: BackgroundCheckOptions = {}): Promise<Integrity> {
  const check = (): Promise<Integrity> => (options.isolation === "process" ? checkIntegrityInChildWith(path, options, () => undefined) : checkIntegrityInBackgroundWith(path, options, () => undefined));
  return options.telemetry === undefined ? check() : options.telemetry.runAsync("check", check, checkOutcome);
}

/** This function checks the path and the options, and gives the input of the worker or of the child. */
function checkInput(path: string, options: BackgroundCheckOptions): WorkerInput {
  if (path === "" || path === ":memory:") throw new RangeError("A check in the background needs the path of a file, not a database in memory.");
  if (options.isolation !== undefined && !(CHECK_ISOLATIONS as readonly unknown[]).includes(options.isolation)) throw new RangeError(`The isolation must be one of ${CHECK_ISOLATIONS.join(", ")}, not ${String(options.isolation)}.`);
  const sql = integritySql(options);
  const busyTimeoutMs = options.busyTimeoutMs ?? 5000;
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0) throw new RangeError(`The busy timeout must be a whole number of 0 or more, not ${String(busyTimeoutMs)}.`);
  const priority = options.priority ?? LOWEST_PRIORITY;
  if (!Number.isInteger(priority) || priority < -20 || priority > LOWEST_PRIORITY) throw new RangeError(`The priority must be a whole number from -20 to 19, not ${String(priority)}.`);
  return { path, sql, busyTimeoutMs };
}

/** The two ends of a promise. */
interface Ends<T> {
  resolve(value: T): void;
  reject(reason: unknown): void;
}

/**
 * This function gives a function that settles a promise one time: the first call does its `finish`, and each later call
 * does nothing. An abort of the signal is also a settle: the promise rejects with the reason, and `stop` ends the work.
 */
function settleOnce(signal: AbortSignal | undefined, reject: (reason: unknown) => void, stop: () => void): (finish: () => void) => void {
  let settled = false;
  const settle = (finish: () => void): void => {
    if (settled) return;
    settled = true;
    signal?.removeEventListener("abort", onAbort);
    finish();
  };
  const onAbort = (): void => {
    settle(() => reject(signal?.reason));
    stop();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  return settle;
}

/** This function settles a promise with the result of the worker or the child. */
function answer(result: WorkerResult, { resolve, reject }: Ends<Integrity>): void {
  if (result.kind === "lines") return resolve(integrityOfLines(result.lines));
  try {
    resolve(integrityOfError(errorOf(result)));
  } catch (error) {
    reject(error);
  }
}

/**
 * This function is `checkIntegrityInBackground` with a seam that gets the worker. A test uses the seam to see the end of
 * the worker after an abort.
 *
 * @param seam - The function that gets the worker after its start.
 */
export function checkIntegrityInBackgroundWith(path: string, options: BackgroundCheckOptions, seam: (worker: Worker) => void): Promise<Integrity> {
  return new Promise<Integrity>((resolve, reject) => {
    const input = checkInput(path, options);
    const { signal } = options;
    signal?.throwIfAborted();

    const worker = new Worker(WORKER_URL, { workerData: input });
    const settle = settleOnce(signal, reject, () => void worker.terminate());
    worker.on("message", (result: WorkerResult) => settle(() => answer(result, { resolve, reject })));
    worker.on("error", (error) => settle(() => reject(error)));
    worker.on("exit", (code) => settle(() => reject(new Error(`The worker of the check stopped with exit code ${String(code)} before its result.`))));
    seam(worker);
  });
}

/**
 * This function is `checkIntegrityInBackground` with the isolation `process`, and a seam that gets the child. A test
 * uses the seam to see the priority of the child and its end after an abort.
 *
 * @param seam - The function that gets the child after its start.
 */
export function checkIntegrityInChildWith(path: string, options: BackgroundCheckOptions, seam: (child: ChildProcess) => void): Promise<Integrity> {
  return new Promise<Integrity>((resolve, reject) => {
    const input = checkInput(path, options);
    const { signal } = options;
    signal?.throwIfAborted();

    const command = childCommand(input, process.pid);
    const child = spawn(process.execPath, command.args, {
      env: command.env,
      stdio: ["ignore", "ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const output: Buffer[] = [];
    const errors: Buffer[] = [];
    child.stdio[RESULT_PIPE]?.on("data", (chunk: Buffer) => output.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => errors.push(chunk));
    const settle = settleOnce(signal, reject, () => void child.kill("SIGKILL"));
    child.on("error", (error) => settle(() => reject(error)));
    child.on("close", (code, killed) => {
      settle(() => {
        const text = Buffer.concat(output).toString("utf8");
        let result: WorkerResult;
        try {
          result = JSON.parse(text) as WorkerResult;
        } catch {
          const tail = Buffer.concat(errors).toString("utf8").trim().slice(-500);
          reject(new Error(`The child of the check stopped with exit code ${String(code)}${killed === null ? "" : ` and the signal ${killed}`} before its result.${tail === "" ? "" : ` ${tail}`}`));
          return;
        }
        answer(result, { resolve, reject });
      });
    });
    if (child.pid !== undefined) {
      try {
        setPriority(child.pid, options.priority ?? LOWEST_PRIORITY);
      } catch (error) {
        // A priority above the priority of the caller needs a right of the system. Then the check does not start.
        settle(() => reject(error));
        child.kill("SIGKILL");
        return;
      }
    }
    seam(child);
  });
}

/** This function makes an error from the fields that the worker sent. It has the fields that `sqliteFault` reads. */
function errorOf(result: Extract<WorkerResult, { kind: "error" }>): Error {
  const error = new Error(result.message);
  Object.assign(error, { code: result.code, errcode: result.errcode, errstr: result.errstr });
  return error;
}
