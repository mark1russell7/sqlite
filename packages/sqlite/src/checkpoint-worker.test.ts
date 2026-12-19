import * as fs from "node:fs";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Checkpointed } from "./checkpoint.ts";
import { checkpoint, setAutocheckpoint } from "./checkpoint.ts";
import {
  checkpointRound,
  checkpointSource,
  checkpointWorker,
  logSaltOf,
  startCheckpointWorker,
  startLogOf,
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
    exists: (path) => wal.has(path),
    list: () => ["a.sqlite", "a.sqlite-wal", "b.sqlite", "notes.txt"],
    now: () => now,
    note: (note) => notes.push(note),
  };
}

describe("the round of checkpoints", () => {
  it("checkpoints each file with a WAL file, also each database file of a folder", () => {
    const round = ports(new Map(), new Set(["/data/main.sqlite-wal", "/data/snapshots/a.sqlite-wal"]));
    checkpointRound(DATA, round, { behind: new Set(), faults: new Map() });
    // A file with no WAL file gets no checkpoint, thus the worker makes no file that a store removed.
    expect(round.done).toEqual(["/data/main.sqlite", "/data/snapshots/a.sqlite"]);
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

describe("the start of the log in a round", () => {
  it("asks the checkpoint for the start only when the request asks, and keeps its time out of the time of the checkpoint", () => {
    const asked: (boolean | undefined)[] = [];
    const base = ports(new Map(), new Set(["/data/main.sqlite-wal"]), 250);
    const round: CheckpointPorts = {
      ...base,
      checkpoint: (path, startLog) => {
        asked.push(startLog);
        const copied = { ...base.checkpoint(path), log: 7, checkpointed: 7 };
        return startLog === true ? { ...copied, logStart: { started: true, ms: 200 } } : copied;
      },
    };
    const state: CheckpointState = { behind: new Set(), faults: new Map() };
    const copied = { kind: "copied", path: "/data/main.sqlite", file: "main.sqlite", busy: false, log: 7, checkpointed: 7 };
    expect(checkpointRound(DATA, round, state)).toEqual([{ ...copied, ms: 250 }]);
    expect(checkpointRound(DATA, round, state, true)).toEqual([{ ...copied, ms: 50, logStart: { started: true, ms: 200 } }]);
    expect(asked).toEqual([false, true]);
  });

  it("does not start the log when a different connection has the write lock, and throws each other fault", () => {
    const failing = (errcode: number): Parameters<typeof startLogOf>[0] => ({
      exec: (sql) => {
        if (sql === "BEGIN IMMEDIATE") throw Object.assign(new Error("a fault of SQLite"), { errcode });
      },
      prepare: () => ({ get: () => undefined }),
      close: () => undefined,
    });
    expect(startLogOf(failing(5), () => 1).started).toBe(false);
    // 261 is SQLITE_BUSY_RECOVERY, and 10 is SQLITE_IOERR.
    expect(startLogOf(failing(261), () => 1).started).toBe(false);
    expect(() => startLogOf(failing(10), () => 1)).toThrow("a fault of SQLite");
  });

  /** This function gives a database with 50 rows in its log, and a worker that does rounds only on request. */
  const withLog = async (test: (parts: { path: string; salt: () => number | undefined; write: () => void; db: ReturnType<typeof openDatabase>; worker: ReturnType<typeof startCheckpointWorker> }) => Promise<void>): Promise<void> => {
    const path = join(folder(), "store.sqlite");
    const db = openDatabase(path, { wal: true, synchronous: "NORMAL" });
    const worker = startCheckpointWorker({ files: [path], everyMs: 600_000, onNote: () => undefined });
    try {
      setAutocheckpoint(db, 0);
      db.exec("CREATE TABLE rows (n INTEGER PRIMARY KEY, body TEXT NOT NULL); PRAGMA user_version = 7");
      const insert = db.prepare("INSERT INTO rows (body) VALUES (?)");
      const write = (): void => void insert.run("x".repeat(1000));
      for (let n = 0; n < 50; n += 1) write();
      await test({ path, salt: () => logSaltOf(fs, path), write, db, worker });
    } finally {
      await worker.stop();
      db.close();
    }
  };

  it("is on the thread of the next write after a round with no option", async () => {
    await withLog(async ({ salt, write, worker }) => {
      const first = salt();
      const [outcome] = await worker.round();
      expect(outcome).not.toHaveProperty("logStart");
      expect(salt()).toBe(first);
      // The write of the main thread starts the log, so it does the sync of the new header.
      write();
      expect(salt()).not.toBe(first);
    });
  });

  it("is on the worker with the option, so no write of the main thread starts the log", async () => {
    await withLog(async ({ salt, write, db, worker }) => {
      await worker.pause();
      for (let step = 0; step < 5; step += 1) {
        const before = salt();
        const [outcome] = await worker.round({ startLog: true });
        expect(outcome).toMatchObject({ kind: "copied", busy: false, logStart: { started: true } });
        const started = salt();
        expect(started).not.toBe(before);
        write();
        expect(salt()).toBe(started);
      }
      // The start changes no data and no version of the schema.
      expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 7 });
      expect(db.prepare("SELECT count(*) AS count FROM rows").get()).toEqual({ count: 55 });
      expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    });
  });

  it("starts an empty log too, for example after a checkpoint with TRUNCATE", async () => {
    await withLog(async ({ salt, write, db, worker }) => {
      checkpoint(db, "TRUNCATE");
      expect(salt()).toBeUndefined();
      const [outcome] = await worker.round({ startLog: true });
      expect(outcome).toMatchObject({ kind: "copied", logStart: { started: true } });
      const started = salt();
      expect(started).toBeDefined();
      write();
      expect(salt()).toBe(started);
    });
  });

  it("tells that the log did not start: a write in progress, a reader of the log, and a page that waits for a copy", async () => {
    await withLog(async ({ path, salt, write, db, worker }) => {
      const first = salt();
      const startOf = async (): Promise<unknown> => {
        const [outcome] = await worker.round({ startLog: true });
        return outcome?.kind === "copied" ? outcome : undefined;
      };
      db.exec("BEGIN IMMEDIATE");
      expect(await startOf()).toMatchObject({ logStart: { started: false } });
      db.exec("ROLLBACK");
      expect(salt()).toBe(first);
      // That round copied the log, so this write starts it. Then a reader holds the snapshot of the new log.
      write();
      const before = salt();
      expect(before).not.toBe(first);
      const reader = openDatabase(path);
      try {
        reader.exec("BEGIN");
        reader.prepare("SELECT count(*) FROM rows").get();
        expect(await startOf()).toMatchObject({ logStart: { started: false } });
        // The pages of this write are after the snapshot of the reader, so they wait for a copy.
        write();
        const waiting = await startOf();
        expect(waiting).toMatchObject({ logStart: { started: false, ms: 0 } });
        expect(salt()).toBe(before);
        reader.exec("COMMIT");
      } finally {
        reader.close();
      }
      expect(await startOf()).toMatchObject({ logStart: { started: true } });
      expect(salt()).not.toBe(before);
    });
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
    expect(source).toContain('await import("node:sqlite")');
    expect(source.indexOf("process.emitWarning =")).toBeLessThan(source.indexOf('import("node:sqlite")'));
  });

  it("refuses a limit that is not a whole number of 1 or more", () => {
    expect(() => startCheckpointWorker({ files: [], everyMs: 0, onNote: () => undefined })).toThrow(RangeError);
    expect(() => startCheckpointWorker({ files: [], slowMs: 1.5, onNote: () => undefined })).toThrow("slowMs");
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
