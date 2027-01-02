import { execFile } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { startProcess } from "@mark1russell7/rigor-bench/fresh";
import { build } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Checkpointed } from "./checkpoint.ts";
import { setAutocheckpoint } from "./checkpoint.ts";
import {
  checkpointRound,
  checkpointSource,
  checkpointWorker,
  startCheckpointWorker,
  type CheckpointData,
  type CheckpointNote,
  type CheckpointPorts,
  type CheckpointReply,
  type CheckpointRequest,
  type CheckpointState,
} from "./checkpoint-worker.ts";
import { openDatabase } from "./database.ts";
import { openFoldSnapshot } from "./fold-snapshot-file.ts";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
});

function folder(): string {
  const path = mkdtempSync(join(tmpdir(), "sqlite-checkpoint-"));
  folders.push(path);
  return path;
}

const DATA: CheckpointData = { files: ["/data/main.sqlite", "/data/readings.sqlite"], folders: ["/data/snapshots"], everyMs: 5000, behindPages: 100, slowMs: 1000 };
const CLEAN: Checkpointed = { busy: false, log: 0, checkpointed: 0 };

// The ports of one round with a script of results. Each checkpoint takes `ms` on the fake clock.
function ports(results: Map<string, Checkpointed | Error>, wal: Set<string>, ms = 10): CheckpointPorts & { readonly notes: CheckpointNote[]; readonly done: string[] } {
  let now = 0;
  const notes: CheckpointNote[] = [];
  const done: string[] = [];
  return {
    notes,
    done,
    checkpoint: (path) => {
      done.push(path);
      now += ms;
      const result = results.get(path) ?? CLEAN;
      if (result instanceof Error) throw result;
      return result;
    },
    // Each database file is there
    exists: (path) => !path.endsWith("-wal") || wal.has(path),
    list: () => ["a.sqlite", "a.sqlite-wal", "b.sqlite", "events.db", "events.db-wal", "notes.txt"],
    now: () => now,
    note: (note) => notes.push(note),
  };
}

describe("the round of checkpoints", () => {
  it("checkpoints each file with a WAL file, also each database file of a folder", () => {
    const round = ports(new Map(), new Set(["/data/main.sqlite-wal", "/data/snapshots/a.sqlite-wal", "/data/snapshots/events.db-wal"]));
    // The data gives one file two times
    checkpointRound({ ...DATA, files: [...DATA.files, "/data/main.sqlite", "/data/snapshots/a.sqlite"] }, round, { behind: new Set(), faults: new Map() });
    // A file with no WAL file gets no checkpoint, thus the worker makes no file that a store removed.
    // The name of a database can have each end.
    expect(round.done).toEqual(["/data/main.sqlite", "/data/snapshots/a.sqlite", "/data/snapshots/events.db"]);
    expect(round.notes).toEqual([]);
  });

  it("gives a note when a WAL file becomes large, when it is small again, and for a new fault", () => {
    const results = new Map<string, Checkpointed | Error>([
      ["/data/main.sqlite", { busy: false, log: 150, checkpointed: 20 }],
      ["/data/readings.sqlite", new Error("disk I/O error")],
    ]);
    const state: CheckpointState = { behind: new Set(), faults: new Map() };
    const round = ports(results, new Set(["/data/main.sqlite-wal", "/data/readings.sqlite-wal"]));
    // The round gives the outcome of each checkpoint, also of a fault.
    expect(checkpointRound(DATA, round, state)).toEqual([
      { kind: "copied", path: "/data/main.sqlite", file: "main.sqlite", ms: 10, busy: false, log: 150, checkpointed: 20 },
      { kind: "fault", path: "/data/readings.sqlite", file: "readings.sqlite", ms: 10, message: "disk I/O error" },
    ]);
    checkpointRound(DATA, round, state);
    // Each note comes at a change only.
    expect(round.notes).toEqual([
      { kind: "behind", file: "main.sqlite", pages: 150, checkpointed: 20 },
      { kind: "fault", file: "readings.sqlite", message: "disk I/O error" },
    ]);
    results.set("/data/main.sqlite", { busy: false, log: 10, checkpointed: 10 });
    results.set("/data/readings.sqlite", CLEAN);
    checkpointRound(DATA, round, state);
    expect(round.notes.slice(2)).toEqual([{ kind: "caught-up", file: "main.sqlite", pages: 10 }]);
    expect(state.faults.size).toBe(0);
  });

  it("gives a note for a slow checkpoint, and a folder that is not there has no file", () => {
    const round = { ...ports(new Map(), new Set(["/data/main.sqlite-wal"]), 2500), list: (): never => { throw new Error("ENOENT"); } };
    checkpointRound(DATA, round, { behind: new Set(), faults: new Map() });
    expect(round.notes).toEqual([{ kind: "slow", file: "main.sqlite", ms: 2500 }]);
  });
});

describe("the pause and the round on request of the body of the worker", () => {
  it("does no round of the timer in a pause, does a round on request also in a pause, and starts the timer again at the resume", () => {
    vi.useFakeTimers();
    try {
      const round = ports(new Map([["/data/main.sqlite", { busy: false, log: 40, checkpointed: 40 }]]), new Set(["/data/main.sqlite-wal"]));
      const replies: CheckpointReply[] = [];
      let receive: (request: CheckpointRequest) => void = () => undefined;
      checkpointWorker(DATA, {
        ...round,
        ready: () => undefined,
        listen: (to) => {
          receive = to;
        },
        reply: (reply) => replies.push(reply),
        startLog: () => ({ kind: "busy" }),
      });
      vi.advanceTimersByTime(DATA.everyMs);
      expect(round.done).toEqual(["/data/main.sqlite"]);
      // The reply of a pause comes at once, because a round is synchronous.
      receive({ kind: "pause", id: 1 });
      expect(replies).toEqual([{ kind: "paused", id: 1 }]);
      vi.advanceTimersByTime(3 * DATA.everyMs);
      expect(round.done).toHaveLength(1);
      receive({ kind: "round", id: 2 });
      expect(replies[1]).toEqual({
        kind: "round-end",
        id: 2,
        outcomes: [{ kind: "copied", path: "/data/main.sqlite", file: "main.sqlite", ms: 10, busy: false, log: 40, checkpointed: 40 }],
      });
      receive({ kind: "resume" });
      vi.advanceTimersByTime(DATA.everyMs);
      expect(round.done).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the worker of checkpoints", () => {
  it("has a source that names the functions of this build, and the filter of the warning", () => {
    const source = checkpointSource();
    expect(source).toContain(`${checkpointRound.name}(data, ports, state)`);
    const load = source.indexOf('process.getBuiltinModule("node:sqlite")');
    expect(load).toBeGreaterThan(-1);
    expect(source.indexOf("process.emitWarning =")).toBeLessThan(load);
    // A module with an await at its top level can stop the process at a terminate, on Node.js 22.13
    expect(source).not.toMatch(/\bawait\b/);
  });

  it("refuses a limit that is not a whole number of 1 or more", () => {
    expect(() => startCheckpointWorker({ files: [], everyMs: 0, onNote: () => undefined })).toThrow(RangeError);
    expect(() => startCheckpointWorker({ files: [], slowMs: 1.5, onNote: () => undefined })).toThrow("slowMs");
    // A longer time gives a timer of 1 ms
    expect(() => startCheckpointWorker({ files: [], everyMs: 2 ** 31, onNote: () => undefined })).toThrow("everyMs must be 2147483647 or less");
  });

  it.runIf(process.platform !== "win32")("checkpoints a file with a backslash in its name", async () => {
    const path = join(folder(), "a\\b.db");
    const db = openDatabase(path, { autocheckpointPages: 0 });
    db.exec("CREATE TABLE t (x)");
    const worker = startCheckpointWorker({ files: [path], everyMs: 1_000_000, onNote: () => undefined });
    try {
      expect(await worker.round()).toMatchObject([{ kind: "copied", path }]);
    } finally {
      await worker.stop();
      db.close();
    }
  });

  it.each([
    ["keepNames", { keepNames: true }],
    ["keepNames and short names", { keepNames: true, minify: true }],
    ["an old target", { target: "es2017" }],
  ])("starts from a bundle with %s", { timeout: 30_000 }, async (_name, options) => {
    const made = folder();
    const path = join(made, "bundle.db");
    const script = `import { startCheckpointWorker } from ${JSON.stringify(join(import.meta.dirname, "checkpoint-worker.ts"))};
      import { DatabaseSync } from "node:sqlite";
      const db = new DatabaseSync(${JSON.stringify(path)});
      db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (x)");
      const worker = startCheckpointWorker({ files: [], folders: [${JSON.stringify(made)}], everyMs: 50, onNote: () => undefined, onEnd: (error) => console.log("ended " + String(error)) });
      (async () => {
        const round = await worker.round();
        // The rounds of the timer also operate
        await new Promise((resolve) => setTimeout(resolve, 200));
        const log = await worker.startLog();
        console.log([...round, ...log].map((one) => one.kind + (one.message ?? "")).join(" "));
        await worker.stop();
        db.close();
      })();`;
    const outfile = join(made, "bundle.mjs");
    await build({ stdin: { contents: script, resolveDir: import.meta.dirname, loader: "ts" }, bundle: true, platform: "node", format: "esm", outfile, logLevel: "error", ...options });
    const { stdout } = await promisify(execFile)(process.execPath, [outfile], { timeout: 20_000 });
    expect(stdout.trim()).toBe("copied started");
  });

  it("checkpoints a WAL file that the writes of the main connection grow, and its stop ends it", async () => {
    const path = join(folder(), "store.sqlite");
    const db = openDatabase(path, { wal: true, synchronous: "NORMAL" });
    try {
      setAutocheckpoint(db, 0);
      db.exec("CREATE TABLE rows (n INTEGER PRIMARY KEY, body TEXT NOT NULL)");
      const insert = db.prepare("INSERT INTO rows (body) VALUES (?)");
      for (let n = 0; n < 200; n += 1) insert.run("x".repeat(1000));
      // With no automatic checkpoint, the pages are in the WAL file only.
      const before = statSync(path).size;
      expect(statSync(`${path}-wal`).size).toBeGreaterThan(100_000);
      const notes: CheckpointNote[] = [];
      const ends: unknown[] = [];
      const worker = startCheckpointWorker({ files: [path], everyMs: 20, onNote: (note) => notes.push(note), onEnd: (error) => ends.push(error) });
      await worker.ready;
      // The checkpoint of the worker copies the pages into the database file.
      await vi.waitFor(() => expect(statSync(path).size).toBeGreaterThan(before + 100_000), { timeout: 10_000, interval: 20 });
      await worker.stop();
      // After the stop, no checkpoint comes: the new pages stay in the WAL file.
      const stopped = statSync(path).size;
      for (let n = 0; n < 200; n += 1) insert.run("y".repeat(1000));
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(statSync(path).size).toBe(stopped);
      // A stop is not an end with a fault, and a second stop gives the same promise.
      expect(ends).toEqual([]);
      expect(worker.stop()).toBe(worker.stop());
      expect(notes).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("does no round of the timer in a pause, a round on request copies the log, and a stopped worker refuses each request", async () => {
    const path = join(folder(), "store.sqlite");
    const db = openDatabase(path, { wal: true, synchronous: "NORMAL" });
    const worker = startCheckpointWorker({ files: [path], everyMs: 20, onNote: () => undefined });
    try {
      setAutocheckpoint(db, 0);
      db.exec("CREATE TABLE rows (n INTEGER PRIMARY KEY, body TEXT NOT NULL)");
      // Two pauses need two resumes.
      await Promise.all([worker.pause(), worker.pause()]);
      const insert = db.prepare("INSERT INTO rows (body) VALUES (?)");
      for (let n = 0; n < 200; n += 1) insert.run("x".repeat(1000));
      const before = statSync(path).size;
      worker.resume();
      await new Promise((resolve) => setTimeout(resolve, 200));
      // Ten periods of the timer give no copy in the pause.
      expect(statSync(path).size).toBe(before);
      const [outcome, ...others] = await worker.round();
      expect(others).toEqual([]);
      expect(outcome).toMatchObject({ kind: "copied", file: "store.sqlite", busy: false });
      expect(outcome?.kind === "copied" && outcome.log > 0 && outcome.checkpointed === outcome.log).toBe(true);
      expect(statSync(path).size).toBeGreaterThan(before + 100_000);
      // After the last resume, the rounds of the timer copy the log again.
      worker.resume();
      for (let n = 0; n < 200; n += 1) insert.run("y".repeat(1000));
      const resumed = statSync(path).size;
      await vi.waitFor(() => expect(statSync(path).size).toBeGreaterThan(resumed + 100_000), { timeout: 10_000, interval: 20 });
    } finally {
      await worker.stop();
      db.close();
    }
    await expect(worker.round()).rejects.toThrow("ended");
    await expect(worker.pause()).rejects.toThrow("ended");
  });

  it("does not stop the process when a stop comes directly after the start", async () => {
    // A stop in the last part of the evaluation of the module of a worker can stop the whole process. Thus a child has the workers.
    const script = [
      'import { Worker } from "node:worker_threads";',
      `const url = new URL("data:text/javascript," + encodeURIComponent(${JSON.stringify(checkpointSource())}));`,
      "const workerData = { files: [], folders: [], everyMs: 1000000, behindPages: 1, slowMs: 1 };",
      "for (let n = 0; n < 200; n += 1) {",
      "  const worker = new Worker(url, { workerData, env: {}, execArgv: [], stdout: true, stderr: true });",
      '  await new Promise((resolve) => worker.once("message", resolve));',
      "  const until = performance.now() + (n % 20) * 0.02;",
      "  while (performance.now() < until);",
      "  await worker.terminate();",
      "}",
      'console.log("each worker ended");',
    ].join("\n");
    const exit = await startProcess([process.execPath, "--input-type=module", "--eval", script], { timeoutMs: 60_000, maxBuffer: 2 ** 20 });
    expect(exit.stderr).toBe("");
    expect(exit.stdout).toBe("each worker ended\n");
  }, 70_000);

  it("lets the process end with no stop, and keeps it until the reply of a request", async () => {
    const script = [
      `import { startCheckpointWorker } from ${JSON.stringify(new URL("./checkpoint-worker.ts", import.meta.url).href)};`,
      "const worker = startCheckpointWorker({ files: [], onNote: () => undefined });",
      // The wait has no timer and no other work, thus only the worker can keep the process
      "await worker.ready;",
      'console.log("ready");',
      "await worker.round();",
      'console.log("round");',
      "await new Promise((resolve) => setTimeout(resolve, 20));",
      "await worker.pause();",
      'console.log("paused");',
    ].join("\n");
    const exit = await startProcess([process.execPath, "--no-warnings", "--experimental-strip-types", "--input-type=module", "--eval", script], { timeoutMs: 15_000, maxBuffer: 2 ** 20 });
    expect(exit.stderr).toBe("");
    expect(exit.stdout).toBe("ready\nround\npaused\n");
    expect(exit).toMatchObject({ code: 0 });
  }, 20_000);

  it("keeps a WAL file with no database file, and makes no database", async () => {
    const from = join(folder(), "app.sqlite");
    const db = openDatabase(from, { autocheckpointPages: 0 });
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t DEFAULT VALUES");
    const lost = folder();
    copyFileSync(`${from}-wal`, join(lost, "app.sqlite-wal"));
    db.close();
    const size = statSync(join(lost, "app.sqlite-wal")).size;
    const worker = startCheckpointWorker({ files: [join(lost, "app.sqlite")], onNote: () => undefined });
    try {
      expect(await worker.round()).toEqual([]);
      expect(await worker.startLog()).toEqual([]);
    } finally {
      await worker.stop();
    }
    expect(readdirSync(lost)).toEqual(["app.sqlite-wal"]);
    expect(statSync(join(lost, "app.sqlite-wal")).size).toBe(size);
    expect(size).toBeGreaterThan(0);
  });

  it("opens a file with the characters of a URI in its path", async () => {
    const path = join(folder(), "a b#c%20d.sqlite");
    const db = openDatabase(path, { autocheckpointPages: 0 });
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY)");
    const worker = startCheckpointWorker({ files: [path], onNote: () => undefined });
    try {
      const [outcome] = await worker.round();
      expect(outcome).toMatchObject({ kind: "copied", busy: false });
      expect((outcome as { log: number }).log).toBeGreaterThan(0);
    } finally {
      await worker.stop();
      db.close();
    }
    expect(existsSync(path)).toBe(true);
  });

  it("refuses a pause after the stop or the end of the worker, also when an earlier pause is open", async () => {
    const stopped = startCheckpointWorker({ files: [], onNote: () => undefined });
    await stopped.pause();
    const stop = stopped.stop();
    // The thread did not end yet, but the caller stopped it.
    await expect(stopped.pause()).rejects.toThrow("ended");
    await stop;
    await expect(stopped.pause()).rejects.toThrow("ended");

    // The end of the thread with no call of `stop`, as after a crash.
    const unref = vi.spyOn(Worker.prototype, "unref");
    let end: () => void = () => undefined;
    const ended = new Promise<void>((resolve) => {
      end = resolve;
    });
    const crashed = startCheckpointWorker({ files: [], onNote: () => undefined, onEnd: () => end() });
    await crashed.pause();
    const thread = unref.mock.contexts[0] as Worker;
    unref.mockRestore();
    await thread.terminate();
    await ended;
    await expect(crashed.pause()).rejects.toThrow("ended");
  });
});

describe("the checkpoint of a snapshot file", () => {
  const KEY = { version: 1, key: "k" };
  const MARK = { seq: 1, id: "e-a" };
  const rows = Array.from({ length: 400 }, (_, n) => ({ part: `p${String(n)}`, value: "v".repeat(2000) }));

  it("leaves the checkpoints of a write in chunks to a different thread when its automatic checkpoint is off", async () => {
    const path = join(folder(), "snapshot.sqlite");
    const store = openFoldSnapshot(path, { wal: true });
    try {
      store.setAutocheckpoint(0);
      await store.writeInChunks(KEY, MARK, rows, { rows: 50 });
      // With no checkpoint after each transaction, the WAL file keeps the pages of each of the 800 KB.
      expect(statSync(`${path}-wal`).size).toBeGreaterThan(800_000);
      // The member `checkpoint` copies them, and `TRUNCATE` makes the WAL file empty.
      expect(store.checkpoint("TRUNCATE").busy).toBe(false);
      expect(statSync(`${path}-wal`).size).toBe(0);
    } finally {
      store.close();
    }
  });

  it("does a checkpoint after each transaction with the default, and with the option checkpoint true when it is off", async () => {
    const path = join(folder(), "snapshot.sqlite");
    const store = openFoldSnapshot(path, { wal: true, autocheckpointPages: 0 });
    try {
      let largest = 0;
      const pause = (): Promise<void> => {
        largest = Math.max(largest, statSync(`${path}-wal`).size);
        return Promise.resolve();
      };
      await store.writeInChunks(KEY, MARK, rows, { rows: 50, pause, checkpoint: true });
      expect(largest).toBeLessThan(400_000);
      // The option of the open is the start value of the member: a write with no option leaves the checkpoints too.
      store.checkpoint("TRUNCATE");
      await store.writeInChunks(KEY, { seq: 2, id: "e-b" }, rows, { rows: 50 });
      expect(statSync(`${path}-wal`).size).toBeGreaterThan(800_000);
      store.setAutocheckpoint(1000);
      store.checkpoint("TRUNCATE");
      largest = 0;
      await store.writeInChunks(KEY, { seq: 3, id: "e-c" }, rows, { rows: 50, pause });
      expect(largest).toBeLessThan(400_000);
    } finally {
      store.close();
    }
  });

  it("refuses a bad count of pages", () => {
    const store = openFoldSnapshot(":memory:");
    try {
      expect(() => store.setAutocheckpoint(-1)).toThrow(RangeError);
    } finally {
      store.close();
    }
  });
});
