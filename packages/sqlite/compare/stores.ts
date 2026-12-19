/**
 * The arms of the store comparison. Each arm has a writer for the child `writer.ts` and the operations of the driver
 * `run.ts`: the build of a log, the history of one record, the backup and its restore, the check of the acknowledged
 * writes after a stop, and the lock files that a stop leaves.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { MongoClient } from "mongodb";
import { checkIntegrity, checkpoint, openDatabase, openEventLog, snapshot } from "../src/index.ts";
import { type Arm, buildEvent, type ChangeEvent, parseChangeEvent, recordPath } from "./shared.ts";

/** The places of one arm at one rung. */
export interface Place {
  readonly arm: Arm;
  /** The folder of the arm. The driver empties it before the build. */
  readonly dir: string;
  readonly events: number;
  /** The address of the Mongo server, only for the arm `mongo`. */
  readonly mongoUri?: string | undefined;
}

/** The writer of one child process. */
export interface Writer {
  /** This function writes one event. It ends when the store acknowledges the write. */
  write(event: ChangeEvent): Promise<void>;
  /** This function gives the count of processes that the writer started. */
  starts(): number;
  close(): Promise<void>;
}

/** The result of the backup and the restore of one arm. */
export interface BackupFacts {
  readonly ms: number;
  readonly bytes: number;
  readonly restoreMs: number;
  readonly restoredEvents: number;
}

/** The operations of the driver on one arm. */
export interface ArmOps {
  /** This function writes the log of `events` events, and gives the version of the store. */
  build(): Promise<string>;
  /** This function gives the count of events of each key, in the order of the keys. The driver times each call. */
  history(key: string): Promise<number>;
  backup(): Promise<BackupFacts>;
  /** This function gives the count of the ids that the store does not have. */
  missing(ids: readonly string[]): Promise<number>;
  /** This function gives the lock files that stay in the store. */
  staleLocks(): string[];
  /** This function removes the lock files of `staleLocks`: the manual step after a stop. */
  clearLocks(): void;
  /** This function gives the resident memory of the server of the store, or null for a store with no server. */
  serverRss(): Promise<number | null>;
}

/** The count of events of each transaction or batch of a build. */
const BUILD_BATCH = 10_000;

/** This function gives the sum of the sizes of the files in a folder. */
export function folderBytes(path: string): number {
  if (!existsSync(path)) return 0;
  const info = statSync(path);
  if (!info.isDirectory()) return info.size;
  let bytes = 0;
  for (const name of readdirSync(path)) bytes += folderBytes(join(path, name));
  return bytes;
}

/** This function stops the thread for `ms` milliseconds, with no process start and no busy loop. */
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// ---------------------------------------------------------------------------------------------------------------------
// git: a commit queue that pushes each write, with a bare repository in the same folder as the remote
// ---------------------------------------------------------------------------------------------------------------------

/** The author and the committer of each commit of the arm `git`. */
const GIT_PERSON = {
  GIT_AUTHOR_NAME: "Bench",
  GIT_AUTHOR_EMAIL: "bench@example.invalid",
  GIT_COMMITTER_NAME: "Bench",
  GIT_COMMITTER_EMAIL: "bench@example.invalid",
};

/** The result of one git command. */
interface GitOut {
  readonly ok: boolean;
  readonly out: string;
}

/** This function starts one git command, with no shell. */
function runGit(cwd: string, args: readonly string[], env: Record<string, string> = {}, input?: string): GitOut {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 256 * 2 ** 20,
    env: { ...process.env, ...GIT_PERSON, LC_ALL: "C", ...env },
    ...(input === undefined ? {} : { input }),
  });
  if (result.error) return { ok: false, out: result.error.message };
  return { ok: result.status === 0, out: `${result.stdout}${result.stderr}` };
}

/** This function starts one git command and throws when it fails. */
function mustGit(cwd: string, args: readonly string[], env?: Record<string, string>, input?: string): string {
  const result = runGit(cwd, args, env, input);
  if (!result.ok) throw new Error(`git ${args.join(" ")} failed: ${result.out.trim().slice(0, 400)}`);
  return result.out;
}

/** The places of the arm `git`. */
function gitPlaces(dir: string): {
  remote: string;
  work: string;
  lock: string;
} {
  return {
    remote: join(dir, "remote.git"),
    work: join(dir, "work"),
    lock: join(dir, "push.lock"),
  };
}

/**
 * This function takes the push lock of the arm `git`, as the commit queue of the site has one. The lock is a folder with
 * the process id of its holder. A waiter takes the lock of a holder that does not run.
 */
function takeLock(lock: string, timeoutMs = 300_000): void {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      mkdirSync(lock);
      writeFileSync(join(lock, "pid"), String(process.pid));
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    let holder = Number.NaN;
    try {
      holder = Number(readFileSync(join(lock, "pid"), "utf8"));
    } catch {
      // The holder removes its lock at the same time
    }
    if (Number.isInteger(holder) && holder > 0 && !alive(holder)) rmSync(lock, { recursive: true, force: true });
    if (Date.now() > end) throw new Error(`The push lock ${lock} stayed taken for ${String(timeoutMs)} ms.`);
    pause(2);
  }
}

/** This function tells if a process runs. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The count of tries of a push that origin refuses, as the commit queue of the site has. */
const PUSH_TRIES = 3;

/**
 * The writer of the arm `git`. Each write does the steps of `commitSteps` of the site: `rev-parse`, `read-tree` and
 * `add` on a temporary index, `write-tree`, `commit-tree`, `push`, `update-ref` and `reset`. A refused push gets a
 * `fetch` and a new commit on the commit of origin.
 */
function gitWriter(place: Place): Writer {
  const { work, lock } = gitPlaces(place.dir);
  const gitDir = join(work, ".git");
  const index = {
    GIT_INDEX_FILE: join(gitDir, `bench-index-${String(process.pid)}`),
  };
  let starts = 0;
  const git = (args: readonly string[], env?: Record<string, string>, input?: string): GitOut => {
    starts += 1;
    const t = performance.now();
    const result = runGit(work, args, env, input);
    if (process.env["COMPARE_TRACE"] === "1") process.stderr.write(`${String(process.pid)} git ${args[0] ?? ""} ${(performance.now() - t).toFixed(0)} ms${result.ok ? "" : " failed"}
`);
    return result;
  };
  const must = (args: readonly string[], env?: Record<string, string>, input?: string): string => {
    const result = git(args, env, input);
    if (!result.ok) throw new Error(`git ${args[0] ?? ""} failed: ${result.out.trim().slice(0, 400)}`);
    return result.out;
  };
  /** The commit of the path on a parent: a temporary index with the tree of the parent and the work file. */
  const commitOn = (parent: string, parentTree: string, path: string, message: string): string => {
    must(["read-tree", parentTree], index);
    must(["--literal-pathspecs", "add", "--", path], index);
    const tree = must(["write-treee"], index).trim();
    return must(["commit-tree", tree, "-p", parent, "-F", "-"], undefined, message).trim();
  };
  return {
    async write(event) {
      const path = recordPath(event.key);
      const waitStart = performance.now();
      takeLock(lock);
      if (process.env["COMPARE_TRACE"] === "1") process.stderr.write(`${String(process.pid)} lock wait ${(performance.now() - waitStart).toFixed(0)} ms
`);
      try {
        mkdirSync(dirname(join(work, path)), { recursive: true });
        writeFileSync(join(work, path), `${JSON.stringify(event, null, 2)}\n`);
        const [old = "", oldTree = ""] = must(["rev-parse", "HEAD", "HEAD^{tree}"]).trim().split(/\s+/);
        let next = commitOn(old, oldTree, path, event.id);
        for (let tries = 1; ; tries++) {
          const pushed = git(["push", "-q", "origin", `${next}:refs/heads/main`]);
          if (pushed.ok) break;
          if (tries >= PUSH_TRIES) throw new Error(`git push failed: ${pushed.out.trim().slice(0, 400)}`);
          must(["fetch", "-q", "origin", "main"]);
          const [up = "", upTree = ""] = must(["rev-parse", "refs/remotes/origin/main", "refs/remotes/origin/main^{tree}"]).trim().split(/\s+/);
          next = commitOn(up, upTree, path, event.id);
        }
        // The branch moves with a compare and swap. After a stop of an earlier writer, the branch can be behind origin.
        if (!git(["update-ref", "-m", `bench: ${event.id}`, "refs/heads/main", next]).ok) throw new Error("git update-ref failed");
        must(["--literal-pathspecs", "reset", "-q", next, "--", path]);
      } finally {
        rmSync(lock, { recursive: true, force: true });
      }
    },
    starts: () => starts,
    async close() {
      rmSync(index.GIT_INDEX_FILE, { force: true });
    },
  };
}

/** This function writes the history of the arm `git` with `git fast-import`: one commit for each event. */
async function buildGit(place: Place): Promise<string> {
  const { remote, work } = gitPlaces(place.dir);
  mkdirSync(remote, { recursive: true });
  mustGit(remote, ["init", "-q", "--bare", "-b", "main"]);
  const child = spawn("git", ["-C", remote, "fast-import", "--quiet", "--done"], {
    stdio: ["pipe", "ignore", "pipe"],
    windowsHide: true,
    env: { ...process.env, LC_ALL: "C" },
  });
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    errors += text;
  });
  const ended = new Promise<number>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? -1));
  });
  const start = Math.floor(Date.UTC(2026, 0, 1) / 1000);
  let chunk: string[] = [];
  const flush = async (): Promise<void> => {
    if (chunk.length === 0) return;
    const text = chunk.join("");
    chunk = [];
    if (!child.stdin.write(text)) await new Promise<void>((resolve) => child.stdin.once("drain", resolve));
  };
  for (let n = 0; n < place.events; n++) {
    const event = buildEvent(n, place.events);
    const body = `${JSON.stringify(event, null, 2)}\n`;
    chunk.push(
      `commit refs/heads/main\ncommitter Bench <bench@example.invalid> ${String(start + n)} +0000\ndata ${String(Buffer.byteLength(event.id))}\n${event.id}\n`,
      `M 100644 inline ${recordPath(event.key)}\ndata ${String(Buffer.byteLength(body))}\n${body}\n`,
    );
    if (chunk.length >= 2000) await flush();
  }
  await flush();
  child.stdin.end("done\n");
  const code = await ended;
  if (code !== 0) throw new Error(`git fast-import failed with the code ${String(code)}: ${errors.slice(0, 400)}`);
  mustGit(place.dir, ["clone", "-q", remote, work]);
  mustGit(work, ["config", "core.autocrlf", "false"]);
  return mustGit(place.dir, ["--version"]).trim();
}

/** The lock files of git that a stop can leave. */
function gitLocks(place: Place): string[] {
  const { remote, work, lock } = gitPlaces(place.dir);
  const candidates = [
    join(work, ".git", "index.lock"),
    join(work, ".git", "refs", "heads", "main.lock"),
    join(work, ".git", "refs", "remotes", "origin", "main.lock"),
    join(work, ".git", "packed-refs.lock"),
    join(remote, "refs", "heads", "main.lock"),
    join(remote, "packed-refs.lock"),
  ];
  const found = candidates.filter((path) => existsSync(path)).map((path) => path.slice(place.dir.length + 1).replaceAll("\\", "/"));
  // The push lock of a holder that does not run is no block: the next writer takes it.
  if (existsSync(lock)) found.push("push.lock (taken again by the next writer)");
  return found;
}

function gitOps(place: Place): ArmOps {
  const { remote, work } = gitPlaces(place.dir);
  return {
    build: () => buildGit(place),
    async history(key) {
      const out = mustGit(work, ["log", "--format=%H", "--", recordPath(key)]);
      return out.split("\n").filter(Boolean).length;
    },
    async backup() {
      // Each write is a push, so the remote is the backup. The restore is a clone with a transfer of the pack.
      const restored = join(place.dir, "restored");
      const start = performance.now();
      mustGit(place.dir, ["clone", "-q", "--no-local", remote, restored]);
      const restoredEvents = Number(mustGit(restored, ["rev-list", "--count", "HEAD"]).trim());
      const restoreMs = performance.now() - start;
      const bytes = folderBytes(remote);
      rmSync(restored, { recursive: true, force: true });
      return { ms: 0, bytes, restoreMs, restoredEvents };
    },
    async missing(ids) {
      const out = mustGit(remote, ["log", "-n", String(ids.length + 2000), "--format=%s", "main"]);
      const have = new Set(out.split("\n"));
      return ids.filter((id) => !have.has(id)).length;
    },
    staleLocks: () => gitLocks(place),
    clearLocks() {
      for (const name of gitLocks(place))
        rmSync(join(place.dir, name.split(" ")[0] as string), {
          recursive: true,
          force: true,
        });
    },
    serverRss: async () => null,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// sqlite: the event log of this package, with an index of the key of each record
// ---------------------------------------------------------------------------------------------------------------------

/** The value of the pragma `synchronous` of an arm of SQLite. */
function synchronousOf(arm: Arm): "FULL" | "NORMAL" {
  return arm === "sqlite-normal" ? "NORMAL" : "FULL";
}

/** The index of the key of each record. The history of a record reads it. */
const KEY_INDEX = "CREATE INDEX IF NOT EXISTS events_key ON events (json_extract(body, '$.key'), seq)";

const HISTORY_SQL = "SELECT body FROM events WHERE json_extract(body, '$.key') = ? ORDER BY seq";

function sqlitePath(place: Place): string {
  return join(place.dir, "events.db");
}

function sqliteWriter(place: Place): Writer {
  const log = openEventLog(sqlitePath(place), parseChangeEvent, {
    synchronous: synchronousOf(place.arm),
    busyTimeoutMs: 60_000,
  });
  return {
    async write(event) {
      const result = log.append(event);
      if (result.kind !== "added") throw new Error(`The append of ${event.id} gave ${result.kind}.`);
    },
    starts: () => 0,
    async close() {
      log.close();
    },
  };
}

function sqliteOps(place: Place): ArmOps {
  const path = sqlitePath(place);
  return {
    async build() {
      const log = openEventLog(path, parseChangeEvent, {
        synchronous: synchronousOf(place.arm),
      });
      try {
        for (let from = 0; from < place.events; from += BUILD_BATCH) {
          const batch: ChangeEvent[] = [];
          for (let n = from; n < Math.min(from + BUILD_BATCH, place.events); n++) batch.push(buildEvent(n, place.events));
          log.appendAll(batch);
        }
      } finally {
        log.close();
      }
      const db = openDatabase(path);
      try {
        db.exec(KEY_INDEX);
        if (checkpoint(db, "TRUNCATE").busy) throw new Error(`A different connection stopped the checkpoint of ${path}.`);
        return `SQLite ${(db.prepare("SELECT sqlite_version() AS v").get() as { v: string }).v}`;
      } finally {
        db.close();
      }
    },
    async history(key) {
      const db = openDatabase(path, { readOnly: true });
      try {
        return (db.prepare(HISTORY_SQL).all(key) as { body: string }[]).map((row) => parseChangeEvent(JSON.parse(row.body))).length;
      } finally {
        db.close();
      }
    },
    async backup() {
      const copy = join(place.dir, "backup.db");
      const db = openDatabase(path);
      let bytes: number;
      const start = performance.now();
      try {
        bytes = snapshot(db, copy).bytes;
      } finally {
        db.close();
      }
      const ms = performance.now() - start;
      const restored = join(place.dir, "restored.db");
      const restoreStart = performance.now();
      copyFileSync(copy, restored);
      const log = openEventLog(restored, parseChangeEvent);
      let restoredEvents: number;
      try {
        restoredEvents = log.count();
      } finally {
        log.close();
      }
      const check = openDatabase(restored, { readOnly: true });
      try {
        const integrity = checkIntegrity(check, { quick: true });
        if (!integrity.ok) throw new Error(`The restored file is not good: ${JSON.stringify(integrity)}`);
      } finally {
        check.close();
      }
      const restoreMs = performance.now() - restoreStart;
      for (const file of [copy, restored, `${restored}-wal`, `${restored}-shm`]) rmSync(file, { force: true });
      return { ms, bytes, restoreMs, restoredEvents };
    },
    async missing(ids) {
      const log = openEventLog(path, parseChangeEvent, {
        busyTimeoutMs: 60_000,
      });
      try {
        return ids.filter((id) => log.get(id) === undefined).length;
      } finally {
        log.close();
      }
    },
    staleLocks: () => [],
    clearLocks() {},
    serverRss: async () => null,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// mongo: a replica set of one member, as an app in development has it, with the write concern majority and the journal
// ---------------------------------------------------------------------------------------------------------------------

/** The database and the collection of the arm `mongo`. */
const MONGO_DB = "compare";
const MONGO_COLLECTION = "events";

/** The write concern of each write after the build: the server acknowledges a write after its journal is on the disk. */
const DURABLE = { w: "majority", j: true } as const;

/** This function gives a free TCP port of the loopback interface. */
export async function freePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (typeof address === "object" && address !== null ? resolve(address.port) : reject(new Error("No port."))));
    });
  });
}

/** A Mongo server that the driver started. */
export interface MongoServer {
  readonly uri: string;
  readonly version: string;
  /** This function stops the server with no warning: TerminateProcess on Windows, SIGKILL on POSIX. */
  kill(): Promise<void>;
  /** This function stops the server with a shutdown command. */
  stop(): Promise<void>;
}

/** This function starts `mongod` on a folder, and makes the replica set of one member on the first start. */
export async function startMongo(bin: string, dbPath: string, port: number): Promise<MongoServer> {
  mkdirSync(dbPath, { recursive: true });
  const logPath = join(dirname(dbPath), `mongod-${String(port)}-${String(Date.now())}.log`);
  const child: ChildProcess = spawn(
    join(bin, process.platform === "win32" ? "mongod.exe" : "mongod"),
    ["--dbpath", dbPath, "--port", String(port), "--bind_ip", "127.0.0.1", "--replSet", "rs0", "--logpath", logPath],
    { stdio: "ignore", windowsHide: true },
  );
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const uri = `mongodb://127.0.0.1:${String(port)}/?directConnection=true`;
  const end = Date.now() + 120_000;
  let version = "";
  for (;;) {
    if (child.exitCode !== null) throw new Error(`mongod stopped at its start with the code ${String(child.exitCode)}. Its log: ${logPath}`);
    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 2000 });
    try {
      await client.connect();
      const admin = client.db("admin");
      version = String((await admin.command({ buildInfo: 1 }))["version"]);
      const hello = await admin.command({ hello: 1 });
      if (hello["isWritablePrimary"] === true) break;
      if (hello["setName"] === undefined) {
        try {
          await admin.command({
            replSetInitiate: {
              _id: "rs0",
              members: [{ _id: 0, host: `127.0.0.1:${String(port)}` }],
            },
          });
        } catch (error) {
          if (!/already initialized/i.test(String(error))) throw error;
        }
      }
    } catch (error) {
      if (Date.now() > end) throw new Error(`mongod did not become the primary in 120 s: ${String(error)}. Its log: ${logPath}`);
    } finally {
      await client.close();
    }
    if (Date.now() > end) throw new Error(`mongod did not become the primary in 120 s. Its log: ${logPath}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return {
    uri,
    version,
    async kill() {
      child.kill("SIGKILL");
      await exited;
    },
    async stop() {
      const client = new MongoClient(uri, { serverSelectionTimeoutMS: 2000 });
      try {
        await client.connect();
        await client.db("admin").command({ shutdown: 1, force: true });
      } catch {
        // The shutdown ends the connection, so the command gives an error
      } finally {
        await client.close().catch(() => undefined);
      }
      const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
      await exited;
      clearTimeout(timer);
    },
  };
}

function mongoWriter(place: Place): Writer {
  const client = new MongoClient(place.mongoUri ?? "", {
    serverSelectionTimeoutMS: 5000,
  });
  const events = client.db(MONGO_DB).collection<ChangeEvent & { _id: string }>(MONGO_COLLECTION);
  return {
    async write(event) {
      await events.insertOne({ _id: event.id, ...event }, { writeConcern: DURABLE });
    },
    starts: () => 0,
    async close() {
      await client.close();
    },
  };
}

/** The folder of the tools `mongodump` and `mongorestore`. */
function mongoTool(name: string): string {
  const dir = process.env["MONGO_TOOLS"] ?? process.env["MONGO_BIN"] ?? "";
  return join(dir, process.platform === "win32" ? `${name}.exe` : name);
}

function mongoOps(place: Place): ArmOps {
  const uri = place.mongoUri ?? "";
  const withClient = async <T>(work: (client: MongoClient) => Promise<T>): Promise<T> => {
    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10_000 });
    try {
      await client.connect();
      return await work(client);
    } finally {
      await client.close();
    }
  };
  const tool = (name: string, args: readonly string[]): void => {
    const result = spawnSync(mongoTool(name), [`--uri=${uri}`, "--quiet", ...args], { encoding: "utf8", windowsHide: true, maxBuffer: 64 * 2 ** 20 });
    if (result.error || result.status !== 0) throw new Error(`${name} failed: ${result.error?.message ?? ""}${result.stderr.slice(0, 400)}`);
  };
  return {
    build: () =>
      withClient(async (client) => {
        const events = client.db(MONGO_DB).collection<ChangeEvent & { _id: string }>(MONGO_COLLECTION);
        for (let from = 0; from < place.events; from += BUILD_BATCH) {
          const batch = [];
          for (let n = from; n < Math.min(from + BUILD_BATCH, place.events); n++) {
            const event = buildEvent(n, place.events);
            batch.push({ _id: event.id, ...event });
          }
          await events.insertMany(batch, { ordered: true });
        }
        await events.createIndex({ key: 1, n: 1 });
        return `MongoDB ${String((await client.db("admin").command({ buildInfo: 1 }))["version"])}`;
      }),
    history: (key) => withClient(async (client) => (await client.db(MONGO_DB).collection(MONGO_COLLECTION).find({ key }).sort({ n: 1 }).toArray()).length),
    async backup() {
      const archive = join(place.dir, "dump.archive");
      const start = performance.now();
      tool("mongodump", [`--db=${MONGO_DB}`, `--archive=${archive}`]);
      const ms = performance.now() - start;
      const bytes = statSync(archive).size;
      const restoreStart = performance.now();
      tool("mongorestore", [`--archive=${archive}`, `--nsFrom=${MONGO_DB}.*`, "--nsTo=restored.*", "--drop", "--writeConcern={w:'majority',j:true}"]);
      const restoredEvents = await withClient(async (client) => await client.db("restored").collection(MONGO_COLLECTION).countDocuments());
      const restoreMs = performance.now() - restoreStart;
      await withClient(async (client) => await client.db("restored").dropDatabase());
      rmSync(archive, { force: true });
      return { ms, bytes, restoreMs, restoredEvents };
    },
    missing: (ids) =>
      withClient(async (client) => {
        const found = await client
          .db(MONGO_DB)
          .collection<{ _id: string }>(MONGO_COLLECTION)
          .find({ _id: { $in: [...ids] } }, { projection: { _id: 1 } })
          .toArray();
        return ids.length - found.length;
      }),
    staleLocks: () => [],
    clearLocks() {},
    serverRss: () =>
      withClient(async (client) => {
        const status = await client.db("admin").command({ serverStatus: 1 });
        const mem = status["mem"] as { resident?: number } | undefined;
        return typeof mem?.resident === "number" ? mem.resident * 2 ** 20 : null;
      }),
  };
}

/** This function gives the writer of an arm for one child process. */
export function openWriter(place: Place): Writer {
  if (place.arm === "git") return gitWriter(place);
  if (place.arm === "mongo") return mongoWriter(place);
  return sqliteWriter(place);
}

/** This function gives the operations of the driver on an arm. */
export function armOps(place: Place): ArmOps {
  if (place.arm === "git") return gitOps(place);
  if (place.arm === "mongo") return mongoOps(place);
  return sqliteOps(place);
}
