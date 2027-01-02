// The log start of the worker of checkpoints. After a full copy, the next write starts the log again, and SQLite syncs the
// new header of the log on the thread of that write. Each start adds 1 to the first salt of the header of the log. Thus
// these tests read that salt to find the thread that started the log: the connection of the worker, or the main
// connection.
import { seedOf } from "@mark1russell7/rigor-generators";
import { runModel, step, type Step } from "@mark1russell7/rigor-testkit/model";
import * as fc from "fast-check";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { setAutocheckpoint } from "./checkpoint.ts";
import {
  checkpointSource,
  checkpointWorker,
  logStartRound,
  passiveLogStart,
  startCheckpointWorker,
  type CheckpointData,
  type CheckpointOutcome,
  type CheckpointReply,
  type CheckpointRequest,
  type CheckpointRequestKind,
  type LogStart,
  type LogStartOutcome,
  type OpenConnection,
} from "./checkpoint-worker.ts";
import { openDatabase } from "./database.ts";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
});

function folder(): string {
  const path = mkdtempSync(join(tmpdir(), "sqlite-log-start-"));
  folders.push(path);
  return path;
}

/** This function gives the first salt of the header of the log of a file, or `undefined` for a log with no header. */
function salt(path: string): number | undefined {
  try {
    const bytes = readFileSync(`${path}-wal`);
    return bytes.length >= 20 ? bytes.readUInt32BE(16) : undefined;
  } catch {
    return undefined;
  }
}

const Open = DatabaseSync as unknown as OpenConnection;

/** This function opens a main connection in WAL mode with no automatic checkpoint, as with a worker of checkpoints. */
function mainConnection(path: string): DatabaseSync {
  const db = openDatabase(path, { wal: true, synchronous: "NORMAL" });
  setAutocheckpoint(db, 0);
  db.exec("CREATE TABLE IF NOT EXISTS rows (n INTEGER PRIMARY KEY, body BLOB NOT NULL)");
  return db;
}

const write = (db: DatabaseSync, rows: number): void => {
  db.exec("BEGIN IMMEDIATE");
  for (let n = 0; n < rows; n += 1) db.exec("INSERT INTO rows (body) VALUES (randomblob(1000))");
  db.exec("COMMIT");
};

const passiveCopy = (path: string): { log: number; checkpointed: number } => {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout = 0");
    const row = db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get() as { log: number; checkpointed: number };
    return { log: row.log, checkpointed: row.checkpointed };
  } finally {
    db.close();
  }
};

const DATA: CheckpointData = { files: ["/data/main.sqlite", "/data/readings.sqlite", "/data/gone.sqlite"], folders: [], everyMs: 5000, behindPages: 100, slowMs: 1000 };

describe("the log start of each file of a round", () => {
  it("gives the outcome of each file with a WAL file, also a fault, with the time of the clock", () => {
    let now = 0;
    const results = new Map<string, LogStart | Error>([
      ["/data/main.sqlite", { kind: "started", log: 40 }],
      ["/data/readings.sqlite", new Error("disk I/O error")],
    ]);
    const done: string[] = [];
    const outcomes = logStartRound(DATA, {
      exists: (path) => path !== "/data/gone.sqlite-wal",
      list: () => [],
      now: () => now,
      startLog: (path) => {
        done.push(path);
        now += 7;
        const result = results.get(path) ?? { kind: "busy" };
        if (result instanceof Error) throw result;
        return result;
      },
    });
    // A file with no WAL file gets no log start, and a fault does not stop the next file.
    expect(done).toEqual(["/data/main.sqlite", "/data/readings.sqlite"]);
    expect(outcomes).toEqual([
      { kind: "started", log: 40, path: "/data/main.sqlite", file: "main.sqlite", ms: 7 },
      { kind: "fault", path: "/data/readings.sqlite", file: "readings.sqlite", ms: 7, message: "disk I/O error" },
    ]);
  });

  it("replies to a log start also in a pause, and the source of the worker has the log start", () => {
    const replies: CheckpointReply[] = [];
    let receive: (request: CheckpointRequest) => void = () => undefined;
    checkpointWorker(
      { ...DATA, everyMs: 1_000_000 },
      {
        checkpoint: () => ({ busy: false, log: 0, checkpointed: 0 }),
        exists: (path) => path === "/data/main.sqlite" || path === "/data/main.sqlite-wal",
        list: () => [],
        now: () => 0,
        note: () => undefined,
        ready: () => undefined,
        listen: (to) => {
          receive = to;
        },
        reply: (reply) => replies.push(reply),
        startLog: () => ({ kind: "pending", log: 9, checkpointed: 4 }),
      },
    );
    receive({ kind: "pause", id: 1 });
    receive({ kind: "start-log", id: 2 });
    expect(replies).toEqual([
      { kind: "paused", id: 1 },
      { kind: "log-started", id: 2, outcomes: [{ kind: "pending", log: 9, checkpointed: 4, path: "/data/main.sqlite", file: "main.sqlite", ms: 0 }] },
    ]);
    const source = checkpointSource();
    expect(source).toContain(`${passiveLogStart.name}(OpenThere, path, walSalt)`);
    expect(source).toContain(`${logStartRound.name}(data, ports)`);
  });
});

describe("the log start on a connection", () => {
  it("starts the log on its own connection after a full copy, thus the next main write does not start it (the flip)", () => {
    const path = join(folder(), "store.sqlite");
    const main = mainConnection(path);
    try {
      main.exec("PRAGMA user_version = 7");
      // With no log start, the main write after a full copy starts the log: the salt changes at that write.
      write(main, 50);
      const counts = passiveCopy(path);
      expect(counts.checkpointed).toBe(counts.log);
      const copied = salt(path);
      expect(copied).toBeTypeOf("number");
      write(main, 1);
      expect(salt(path)).toBe((copied ?? 0) + 1);
      // With the log start, the connection of the log start starts the log, and the main write adds to it.
      write(main, 50);
      const result = passiveLogStart(Open, path, salt);
      expect(result).toMatchObject({ kind: "started" });
      expect(result.kind === "started" && result.log > 1).toBe(true);
      const started = salt(path);
      expect(started).toBe((copied ?? 0) + 2);
      write(main, 1);
      expect(salt(path)).toBe(started);
      // The write keeps the version and the rows.
      expect(main.prepare("PRAGMA user_version").get()).toEqual({ user_version: 7 });
      expect(main.prepare("SELECT count(*) AS n FROM rows").get()).toEqual({ n: 102 });
    } finally {
      main.close();
    }
  });

  it("gives busy with no wait and no write when the main connection holds the write lock", () => {
    const path = join(folder(), "store.sqlite");
    const main = mainConnection(path);
    try {
      write(main, 20);
      main.exec("BEGIN IMMEDIATE");
      const from = performance.now();
      const result = passiveLogStart(Open, path, salt);
      // The busy timeout of the connection is 0: it does not wait for the lock.
      expect(performance.now() - from).toBeLessThan(1000);
      expect(result).toEqual({ kind: "busy" });
      const copied = salt(path);
      main.exec("COMMIT");
      // The log start did not write, thus the next main write starts the log.
      write(main, 1);
      expect(salt(path)).toBe((copied ?? 0) + 1);
    } finally {
      main.close();
    }
  });

  it("gives pending and does not write when a reader holds pages that the copy cannot take", () => {
    const path = join(folder(), "store.sqlite");
    const main = mainConnection(path);
    const reader = new DatabaseSync(path);
    try {
      write(main, 10);
      reader.exec("BEGIN");
      reader.prepare("SELECT count(*) FROM rows").get();
      write(main, 10);
      const before = salt(path);
      const result = passiveLogStart(Open, path, salt);
      expect(result.kind).toBe("pending");
      expect(result.kind === "pending" && result.checkpointed < result.log).toBe(true);
      expect(salt(path)).toBe(before);
      reader.exec("COMMIT");
    } finally {
      reader.close();
      main.close();
    }
  });

  it("gives held when a reader in the log keeps the log from a new start", () => {
    const path = join(folder(), "store.sqlite");
    const main = mainConnection(path);
    const reader = new DatabaseSync(path);
    try {
      write(main, 10);
      // The reader reads at the end of the log, thus the copy is full, but the reader holds the log.
      reader.exec("BEGIN");
      reader.prepare("SELECT count(*) FROM rows").get();
      const before = salt(path);
      expect(passiveLogStart(Open, path, salt)).toMatchObject({ kind: "held" });
      expect(salt(path)).toBe(before);
      reader.exec("COMMIT");
    } finally {
      reader.close();
      main.close();
    }
  });

  it("gives pending for a file that is not in WAL mode", () => {
    const path = join(folder(), "plain.sqlite");
    const db = new DatabaseSync(path);
    try {
      db.exec("CREATE TABLE t (x)");
      expect(passiveLogStart(Open, path, salt)).toEqual({ kind: "pending", log: -1, checkpointed: -1 });
    } finally {
      db.close();
    }
  });
});

/** The model of a store: the rows, the version, and the facts of the log that tell which write starts the log. */
interface Model {
  rows: number;
  /** This value is true when the log has pages that a passive checkpoint did not copy. */
  pending: boolean;
  /** This value is true when the last copy was full and no write came after it: the next write starts the log. */
  full: boolean;
  /** The count of the log starts of the main connection, and of the connection of the log start. */
  mainStarts: number;
  startLogs: number;
}

interface Sut {
  readonly path: string;
  readonly main: DatabaseSync;
  mainStarts: number;
  startLogs: number;
}

const writeStep = fc.integer({ min: 1, max: 30 }).map(
  (rows): Step<Sut, Model> =>
    step<Sut, Model>(`write ${String(rows)}`, (sut, model) => {
      const before = salt(sut.path);
      write(sut.main, rows);
      if (before !== undefined && salt(sut.path) !== before) sut.mainStarts += 1;
      model.rows += rows;
      if (model.full) model.mainStarts += 1;
      model.full = false;
      model.pending = true;
    }),
);

const copyStep = fc.constant(
  step<Sut, Model>("copy", (sut, model) => {
    const counts = passiveCopy(sut.path);
    expect(counts.checkpointed).toBe(counts.log);
    if (model.pending) model.full = true;
    model.pending = false;
  }),
);

const startStep = fc.constant(
  step<Sut, Model>("start log", (sut, model) => {
    const result = passiveLogStart(Open, sut.path, salt);
    if (result.kind === "started") sut.startLogs += 1;
    // The log start copies the rest. With a log of pages, the copy is full and the write starts the log.
    if (model.pending || model.full) {
      expect(result.kind).toBe("started");
      model.startLogs += 1;
      model.pending = true;
      model.full = false;
    } else expect(["started", "pending"]).toContain(result.kind);
  }),
);

const lockStep = fc.constant(
  step<Sut, Model>("start log in a lock", (sut, model) => {
    sut.main.exec("BEGIN IMMEDIATE");
    try {
      expect(passiveLogStart(Open, sut.path, salt)).toEqual({ kind: "busy" });
    } finally {
      sut.main.exec("COMMIT");
    }
    // The passive checkpoint before the write needs no write lock, thus it copied the log.
    if (model.pending) model.full = true;
    model.pending = false;
  }),
);

describe("the log start in random sequences of writes, copies and log starts", () => {
  it("starts the log on the connection of the log start each time, and the main write never after a log start", async () => {
    await runModel<Sut, Model>({
      create: () => {
        const path = join(folder(), "store.sqlite");
        const main = mainConnection(path);
        main.exec("PRAGMA user_version = 3");
        write(main, 5);
        return { sut: { path, main, mainStarts: 0, startLogs: 0 }, model: { rows: 5, pending: true, full: false, mainStarts: 0, startLogs: 0 } };
      },
      steps: fc.oneof({ arbitrary: writeStep, weight: 4 }, { arbitrary: copyStep, weight: 2 }, { arbitrary: startStep, weight: 2 }, { arbitrary: lockStep, weight: 1 }),
      check: (sut, model) => {
        expect(sut.mainStarts).toBe(model.mainStarts);
        expect(sut.startLogs).toBe(model.startLogs);
        expect(sut.main.prepare("SELECT count(*) AS n FROM rows").get()).toEqual({ n: model.rows });
        expect(sut.main.prepare("PRAGMA user_version").get()).toEqual({ user_version: 3 });
      },
      dispose: (sut) => sut.main.close(),
      maxSteps: 24,
      numRuns: 40,
      parameters: { seed: seedOf("checkpoint.log-start") },
    });
    // Each step syncs a file. A slow disk of a CI runner needs more than the default limit of 5 s.
  }, 60_000);
});

describe("the log start of the worker thread", () => {
  it("starts the log in the worker after a round, thus the next main write does not start it, with telemetry of each request", async () => {
    const path = join(folder(), "store.sqlite");
    const main = mainConnection(path);
    const ended: { kind: CheckpointRequestKind; outcomes: readonly (CheckpointOutcome | LogStartOutcome)[]; error: unknown }[] = [];
    const worker = startCheckpointWorker({
      files: [path],
      everyMs: 1_000_000,
      onNote: () => undefined,
      telemetry: { request: (kind) => ({ end: (outcomes, error) => ended.push({ kind, outcomes, error }) }) },
    });
    try {
      await worker.ready;
      await worker.pause();
      write(main, 50);
      const [round] = await worker.round();
      expect(round?.kind === "copied" && round.checkpointed === round.log).toBe(true);
      const copied = salt(path);
      const [outcome, ...others] = await worker.startLog();
      expect(others).toEqual([]);
      expect(outcome).toMatchObject({ kind: "started", file: "store.sqlite" });
      expect(salt(path)).toBe((copied ?? 0) + 1);
      write(main, 1);
      expect(salt(path)).toBe((copied ?? 0) + 1);
      // A lock of the main connection gives busy: the worker does not wait for the lock.
      write(main, 5);
      await worker.round();
      main.exec("BEGIN IMMEDIATE");
      let busy: readonly LogStartOutcome[];
      try {
        busy = await worker.startLog();
      } finally {
        main.exec("COMMIT");
      }
      expect(busy.map((one) => one.kind)).toEqual(["busy"]);
      expect(ended.map((one) => [one.kind, one.outcomes.map((each) => each.kind), one.error])).toEqual([
        ["pause", [], undefined],
        ["round", ["copied"], undefined],
        ["start-log", ["started"], undefined],
        ["round", ["copied"], undefined],
        ["start-log", ["busy"], undefined],
      ]);
    } finally {
      await worker.stop();
      main.close();
    }
    // A stopped worker refuses the log start, and the telemetry gets the error.
    await expect(worker.startLog()).rejects.toThrow("ended");
    expect(ended.at(-1)).toMatchObject({ kind: "start-log", outcomes: [] });
    expect(ended.at(-1)?.error).toBeInstanceOf(Error);
  });
});
