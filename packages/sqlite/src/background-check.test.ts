import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { getPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkIntegrityInBackground, checkIntegrityInBackgroundWith, checkIntegrityInChildWith, childCommand, LOWEST_PRIORITY, PARENT_WATCH_EVERY } from "./background-check.ts";
import type { LogRecord } from "./event-log.ts";
import { openEventLog } from "./event-log-file.ts";
import { checkIntegrity } from "./recovery.ts";

let folder: string;
let file: string;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "sqlite-background-"));
  file = join(folder, "log.db");
});

afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

interface Padded extends LogRecord {
  readonly pad: string;
}

const parse = (value: unknown): Padded => value as Padded;
/** An event of approximately 950 bytes, so a page of 4096 bytes has approximately 4 events. */
const padded = (n: number): Padded => ({ id: `e${String(n)}`, at: "2026-11-16T00:00:00Z", type: n % 3 === 0 ? "report" : "ack", pad: String(n).padStart(900, "x") });
const PAGE = 4096;

/** This function writes a closed log file of 300 events. */
function writeLog(path: string): void {
  const log = openEventLog(path, parse);
  log.appendAll(Array.from({ length: 300 }, (_, n) => padded(n + 1)));
  log.close();
}

/** This function writes garbage over the pages of the file that have the bodies of some events. */
function breakPages(path: string, ids: readonly string[]): void {
  const bytes = readFileSync(path);
  for (const id of ids) {
    const at = bytes.indexOf(`{"id":"${id}"`);
    expect(at).toBeGreaterThan(PAGE);
    const page = Math.floor(at / PAGE);
    bytes.fill(0xff, page * PAGE, (page + 1) * PAGE);
  }
  writeFileSync(path, bytes);
}

/** This function gives the result of `checkIntegrity` on a new connection to a file. */
function checkHere(path: string, quick: boolean): ReturnType<typeof checkIntegrity> {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return checkIntegrity(db, { quick });
  } finally {
    db.close();
  }
}

/** This function gives a promise of the exit code of a worker. */
const exitOf = (worker: Worker): Promise<number> => new Promise((resolve) => worker.once("exit", resolve));

describe("checkIntegrityInBackground", () => {
  it("passes a good file with the quick check and with the full check", async () => {
    writeLog(file);
    await expect(checkIntegrityInBackground(file, { quick: true })).resolves.toEqual({ ok: true, problems: [] });
    await expect(checkIntegrityInBackground(file)).resolves.toEqual({ ok: true, problems: [] });
  });

  it("gives the problems of a file with broken pages, as checkIntegrity gives them", async () => {
    writeLog(file);
    breakPages(file, ["e40", "e160", "e280"]);
    for (const quick of [true, false]) {
      const integrity = await checkIntegrityInBackground(file, { quick });
      expect(integrity.ok).toBe(false);
      expect(integrity.problems.length).toBeGreaterThan(0);
      expect(integrity).toEqual(checkHere(file, quick));
    }
  });

  it("keeps the limit of problems", async () => {
    writeLog(file);
    breakPages(file, ["e40", "e160", "e280"]);
    const integrity = await checkIntegrityInBackground(file, { quick: true, limit: 1 });
    expect(integrity.problems).toHaveLength(1);
  });

  it("gives one problem for a file that is not a database", async () => {
    writeFileSync(file, Buffer.alloc(8192, 0x41));
    const integrity = await checkIntegrityInBackground(file, { quick: true });
    expect(integrity.ok).toBe(false);
    expect(integrity.problems).toHaveLength(1);
  });

  it("rejects a path with no file, a database in memory and a bad limit", async () => {
    await expect(checkIntegrityInBackground(join(folder, "missing.db"))).rejects.toThrow();
    await expect(checkIntegrityInBackground(":memory:")).rejects.toThrow(RangeError);
    await expect(checkIntegrityInBackground(file, { limit: 0 })).rejects.toThrow(RangeError);
    await expect(checkIntegrityInBackground(file, { busyTimeoutMs: -1 })).rejects.toThrow(RangeError);
  });

  it("does not stop a writer, and examines the commits in the WAL file", async () => {
    const log = openEventLog(file, parse);
    try {
      log.appendAll(Array.from({ length: 50 }, (_, n) => padded(n + 1)));
      const check = checkIntegrityInBackground(file, { quick: true });
      log.append(padded(51));
      await expect(check).resolves.toEqual({ ok: true, problems: [] });
      log.append(padded(52));
      expect(log.count()).toBe(52);
    } finally {
      log.close();
    }
  });

  it("starts no worker when the signal is aborted before the call", async () => {
    writeLog(file);
    const controller = new AbortController();
    const reason = new Error("stop");
    controller.abort(reason);
    let started = false;
    const check = checkIntegrityInBackgroundWith(file, { signal: controller.signal }, () => {
      started = true;
    });
    await expect(check).rejects.toBe(reason);
    expect(started).toBe(false);
  });

  it("has a script with no await, because an abort at the end of such a module can stop the process on Node.js 22.13", () => {
    // The worker and the child have the same body
    const script = childCommand({ path: file, sql: "PRAGMA quick_check", busyTimeoutMs: 1 }, 0).args.at(-1);
    expect(script).toContain('process.getBuiltinModule("node:sqlite")');
    expect(script).not.toMatch(/\bawait\b/);
  });

  it("rejects with the reason of an abort, and the worker ends", async () => {
    writeLog(file);
    const controller = new AbortController();
    const reason = new Error("stop");
    let worker: Worker | undefined;
    const check = checkIntegrityInBackgroundWith(file, { signal: controller.signal }, (started) => {
      worker = started;
    });
    expect(worker).toBeDefined();
    const exit = exitOf(worker as Worker);
    controller.abort(reason);
    await expect(check).rejects.toBe(reason);
    await exit;
    expect(worker?.threadId).toBe(-1);
  });
});

/** This function gives a promise of the end of a child process. */
const closeOf = (child: ChildProcess): Promise<void> => new Promise((resolve) => child.once("close", () => resolve()));

describe("checkIntegrityInBackground in a child process", () => {
  it("gives the same result as the check in a worker, for a good file and for a file with broken pages", async () => {
    writeLog(file);
    await expect(checkIntegrityInBackground(file, { quick: true, isolation: "process" })).resolves.toEqual({ ok: true, problems: [] });
    breakPages(file, ["e40", "e160", "e280"]);
    for (const quick of [true, false]) {
      const integrity = await checkIntegrityInBackground(file, { quick, isolation: "process" });
      expect(integrity.ok).toBe(false);
      expect(integrity).toEqual(checkHere(file, quick));
    }
    await expect(checkIntegrityInBackground(file, { quick: true, limit: 1, isolation: "process" })).resolves.toMatchObject({ problems: [expect.any(String)] });
  });

  it("gives one problem for a file that is not a database, and rejects a path with no file", async () => {
    writeFileSync(file, Buffer.alloc(8192, 0x41));
    await expect(checkIntegrityInBackground(file, { quick: true, isolation: "process" })).resolves.toMatchObject({ ok: false, problems: [expect.any(String)] });
    await expect(checkIntegrityInBackground(join(folder, "missing.db"), { isolation: "process" })).rejects.toThrow();
  });

  it("rejects a bad isolation and a bad priority before a start", async () => {
    await expect(checkIntegrityInBackground(file, { isolation: "fork" as never })).rejects.toThrow(RangeError);
    await expect(checkIntegrityInBackground(file, { isolation: "process", priority: 20 })).rejects.toThrow(RangeError);
    await expect(checkIntegrityInBackground(file, { isolation: "process", priority: 1.5 })).rejects.toThrow(RangeError);
  });

  it("starts the child at the lowest priority, and an abort kills the child at once", async () => {
    writeLog(file);
    const controller = new AbortController();
    const reason = new Error("stop");
    let child: ChildProcess | undefined;
    const check = checkIntegrityInChildWith(file, { signal: controller.signal, isolation: "process" }, (started) => {
      child = started;
    });
    expect(child?.pid).toBeDefined();
    expect(getPriority(child?.pid)).toBe(LOWEST_PRIORITY);
    const close = closeOf(child as ChildProcess);
    controller.abort(reason);
    await expect(check).rejects.toBe(reason);
    await close;
    expect(child?.killed).toBe(true);
  });

  it("passes a good file when a preload of the caller writes to the standard output", async () => {
    writeLog(file);
    const preload = `${file}.preload.cjs`;
    writeFileSync(preload, "process.stdout.write('the agent started');");
    const earlier = process.env["NODE_OPTIONS"];
    process.env["NODE_OPTIONS"] = `--require ${JSON.stringify(preload)}`;
    try {
      expect(await checkIntegrityInBackground(file, { isolation: "process" })).toEqual({ ok: true, problems: [] });
      expect(childCommand({ path: file, sql: "", busyTimeoutMs: 1 }, 0).env).not.toHaveProperty("NODE_OPTIONS");
    } finally {
      if (earlier === undefined) delete process.env["NODE_OPTIONS"];
      else process.env["NODE_OPTIONS"] = earlier;
    }
  });

  it("starts no child when the signal is aborted before the call", async () => {
    writeLog(file);
    const controller = new AbortController();
    controller.abort(new Error("stop"));
    let started = false;
    await expect(checkIntegrityInChildWith(file, { signal: controller.signal, isolation: "process" }, () => (started = true, undefined))).rejects.toThrow("stop");
    expect(started).toBe(false);
  });
});

/** This function tells if a process with the id `pid` is there. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

describe("the child of a check after the end of its parent", () => {
  it("stops itself when its parent is gone, also while the check waits for a lock", { timeout: 20_000 }, async () => {
    // On Windows, the system stops each child of a parent at its exit, so only Linux and macOS examine the watch.
    // A file in the rollback journal mode. The exclusive lock of this connection holds the read of the child.
    const db = new DatabaseSync(file);
    db.exec("PRAGMA journal_mode = DELETE; CREATE TABLE t (x); BEGIN EXCLUSIVE; INSERT INTO t VALUES (1);");
    try {
      const command = childCommand({ path: file, sql: "PRAGMA quick_check", busyTimeoutMs: 60_000 }, 0);
      // The parent starts the child with the parent watch of its own id, writes the id of the child and ends.
      const parentScript = [
        'const { spawn } = require("node:child_process");',
        "const command = JSON.parse(process.env.TEST_COMMAND);",
        "const child = spawn(process.execPath, command.args, { env: { ...command.env, SQLITE_CHECK_PARENT: String(process.pid) }, stdio: \"ignore\" });",
        "setTimeout(() => {",
        "  process.stdout.write(String(child.pid) + ' ' + (child.exitCode === null && child.signalCode === null ? 'running' : 'ended'));",
        "  process.exit(0);",
        "}, 1500);",
      ].join("\n");
      const parent = spawn(process.execPath, ["--eval", parentScript], { env: { ...process.env, TEST_COMMAND: JSON.stringify(command) }, stdio: ["ignore", "pipe", "inherit"] });
      let text = "";
      parent.stdout.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
      await new Promise((resolve) => parent.once("close", resolve));
      const [id, state] = text.split(" ");
      const pid = Number(id);
      expect(Number.isInteger(pid) && pid > 0).toBe(true);
      // The child waits for the lock, so it still runs at the end of its parent.
      expect(state).toBe("running");
      const end = Date.now() + 5 * PARENT_WATCH_EVERY + 5000;
      while (isAlive(pid) && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 100));
      const alive = isAlive(pid);
      if (alive) process.kill(pid, "SIGKILL");
      expect(alive).toBe(false);
    } finally {
      db.exec("ROLLBACK");
      db.close();
    }
  });
});
