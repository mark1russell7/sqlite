/**
 * The driver of the store comparison. The workflow `compare.yml` starts it in CI on a
 * Windows runner:
 * `node compare/run.ts --arms git,sqlite,sqlite-normal,mongo --events 10000,100000 --dir <folder> --records <folder>`.
 *
 * For each rung and arm, the driver builds a log of `n` events in a new folder. Then it measures:
 * - one writer, with `--writes` writes one after the other: the time of each write, the process starts and the memory
 * - `--writers` writers at the same time, with `--writer-writes` writes each: the writes each second and the errors
 * - the history of 20 seeded records: each event of the record, in order
 * - a copy of the store and its restore into a new place, with a check
 * - `--crash-trials` stops with no warning during a run of writes: of the writer for git and SQLite, of the server for
 *   Mongo. The driver counts the acknowledged writes that the store does not have, the lock files that stay, and tells
 *   if a new write works with no manual step.
 *
 * The measures compare the behaviour of three stores, not one timed case of one store. Thus the driver does not use the
 * paired rounds of `@mark1russell7/rigor-bench`. The times depend on the runner, so the comparison operates only in CI.
 * The driver writes one record for each rung and arm to `<records>/compare-<arm>-<n>.json`, and a table to the summary
 * of the job.
 *
 * The ruleset of `main` asks for the check `Compare OK`, so a pull request that breaks the bench does not merge. No
 * measured time fails the check. An error that stops the driver fails it, and a step that does not end fails it.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { random } from "@mark1russell7/rigor-generators";
import { median } from "@mark1russell7/rigor-statistics";
import { type Arm, COMPARE_FORMAT, type CompareRecord, compareTable, isArm, latencyOf, recordKey, recordsOf, type WriterResult } from "./shared.ts";
import { armOps, freePort, type MongoServer, type Place, startMongo } from "./stores.ts";

const WRITER = fileURLToPath(new URL("./writer.ts", import.meta.url));

const { values } = parseArgs({
  options: {
    arms: { type: "string", default: "git,sqlite,sqlite-normal,mongo" },
    events: { type: "string", default: "10000" },
    writes: { type: "string", default: "200" },
    writers: { type: "string", default: "4" },
    "writer-writes": { type: "string", default: "50" },
    "crash-trials": { type: "string", default: "5" },
    "history-queries": { type: "string", default: "20" },
    runner: { type: "string" },
    dir: { type: "string" },
    records: { type: "string" },
    "mongo-bin": { type: "string" },
  },
});

const arms = String(values.arms)
  .split(",")
  .map((each) => each.trim());
for (const arm of arms) if (!isArm(arm)) throw new RangeError(`Each arm must be one of git, sqlite, sqlite-normal and mongo, not ${arm}.`);
const rungs = String(values.events)
  .split(",")
  .map((each) => Number(each.trim()));
for (const events of rungs)
  if (!Number.isSafeInteger(events) || events < 100) throw new RangeError(`Each rung is a whole number of 100 events or more, not ${String(values.events)}.`);
const count = (name: keyof typeof values): number => {
  const value = Number(values[name]);
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`--${name} is a whole number of 1 or more, not ${String(values[name])}.`);
  return value;
};
const writes = count("writes");
const writers = count("writers");
const writerWrites = count("writer-writes");
const crashTrials = count("crash-trials");
const historyQueries = count("history-queries");
if (values.dir === undefined || values.records === undefined) throw new RangeError("The driver needs --dir <folder> and --records <folder>.");
const baseDir = values.dir;
const recordsDir = values.records;
const mongoBin = values["mongo-bin"] ?? process.env["MONGO_BIN"];
if (arms.includes("mongo") && mongoBin === undefined) throw new RangeError("The arm mongo needs --mongo-bin <folder of mongod> or MONGO_BIN.");
const runner = values.runner ?? "local";

/** A writer child that runs. */
interface Running {
  readonly child: ChildProcess;
  /** The ids of the acknowledged writes, in order. */
  readonly acks: string[];
  /** The result line, or undefined when the child stopped before its end. */
  readonly done: Promise<WriterResult | undefined>;
}

/** This function starts one writer child. */
function startWriter(place: Place, writer: number, writeCount: number, run: string, stopOnError = false): Running {
  const args = ["--disable-warning=ExperimentalWarning", WRITER, "--arm", place.arm, "--dir", place.dir, "--events", String(place.events)];
  args.push("--writer", String(writer), "--writes", String(writeCount), "--run", run);
  if (place.mongoUri !== undefined) args.push("--mongo-uri", place.mongoUri);
  if (stopOnError) args.push("--stop-on-error");
  const child = spawn(process.execPath, args, {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const acks: string[] = [];
  let rest = "";
  let result: WriterResult | undefined;
  let errors = "";
  child.stdout?.setEncoding("utf8").on("data", (text: string) => {
    rest += text;
    const lines = rest.split("\n");
    rest = lines.pop() ?? "";
    for (const each of lines) {
      if (each.startsWith("ack ")) acks.push(each.slice(4).trim());
      else if (each.startsWith("{")) result = JSON.parse(each) as WriterResult;
    }
  });
  child.stderr?.setEncoding("utf8").on("data", (text: string) => {
    errors += text;
  });
  const done = new Promise<WriterResult | undefined>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (result === undefined && signal === null && code !== 0)
        reject(new Error(`The writer ${String(writer)} of ${place.arm} stopped with the code ${String(code)}: ${errors.slice(-800)}`));
      else resolve(result);
    });
  });
  return { child, acks, done };
}

/** This function waits for a time. */
async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** This function waits until a writer has `n` acknowledged writes, or throws when the writer stops first. */
async function untilAcks(running: Running, n: number, timeoutMs = 600_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (running.acks.length < n) {
    if (running.child.exitCode !== null) throw new Error(`The writer stopped after ${String(running.acks.length)} writes, before ${String(n)}.`);
    if (Date.now() > end) throw new Error(`The writer made ${String(running.acks.length)} writes in ${String(timeoutMs)} ms, not ${String(n)}.`);
    await sleep(5);
  }
}

/** This function measures one arm at one rung. */
async function measure(arm: Arm, events: number): Promise<CompareRecord> {
  const dir = join(baseDir, `${arm}-${String(events)}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  let server: MongoServer | undefined;
  const mongoPath = join(dir, "db");
  let port = 0;
  if (arm === "mongo") {
    port = await freePort();
    server = await startMongo(mongoBin as string, mongoPath, port);
  }
  const place: Place = { arm, dir, events, mongoUri: server?.uri };
  const ops = armOps(place);
  try {
    const buildStart = performance.now();
    const store = await ops.build();
    const buildMs = performance.now() - buildStart;
    log(`${arm} ${String(events)}: built in ${(buildMs / 1000).toFixed(1)} s (${store})`);

    // One writer, one write after the other
    const sequential = await startWriter(place, 0, writes, "seq").done;
    if (sequential === undefined) throw new Error(`The sequential writer of ${arm} gave no result.`);
    const serverRss = await ops.serverRss();
    log(`${arm} ${String(events)}: ${String(writes)} sequential writes, ${String(sequential.errors)} errors`);

    // Several writers at the same time
    const concurrentStart = performance.now();
    const all = Array.from({ length: writers }, (_, k) => startWriter(place, k + 1, writerWrites, "con"));
    const results = (await Promise.all(all.map((each) => each.done))).filter((each): each is WriterResult => each !== undefined);
    const concurrentWall = performance.now() - concurrentStart;
    const good = results.reduce((sum, each) => sum + each.ms.length, 0);
    const concurrentErrors = writers * writerWrites - good;
    log(`${arm} ${String(events)}: ${String(writers)} writers, ${String(concurrentErrors)} errors`);

    // The history of seeded records
    const draw = random(`sqlite-compare-history-${String(events)}`);
    const historyMs: number[] = [];
    const historyCounts: number[] = [];
    for (let q = 0; q < historyQueries; q++) {
      const key = recordKey(draw.below(recordsOf(events)));
      const t = performance.now();
      historyCounts.push(await ops.history(key));
      historyMs.push(performance.now() - t);
    }

    // The copy and its restore
    const backup = await ops.backup();
    log(`${arm} ${String(events)}: backup ${String(backup.bytes)} bytes, restore ${backup.restoreMs.toFixed(0)} ms`);

    // Stops with no warning
    const crashDraw = random(`sqlite-compare-crash-${arm}-${String(events)}`);
    let acknowledged = 0;
    let lost = 0;
    const staleLocks = new Set<string>();
    let writeAfter = true;
    let writeAfterError = "";
    const recoveries: number[] = [];
    for (let trial = 0; trial < crashTrials; trial++) {
      const running = startWriter(place, 100 + trial, 0, `crash${String(trial)}`, true);
      await untilAcks(running, 5 + crashDraw.below(10));
      await sleep(crashDraw.below(200));
      if (server !== undefined) {
        await server.kill();
        await running.done.catch(() => undefined);
      } else {
        running.child.kill("SIGKILL");
        await running.done.catch(() => undefined);
        // A child of the writer (a git command) does not stop with the writer. Give it the time to end.
        await sleep(3000);
      }
      const acks = [...running.acks];
      for (const lock of ops.staleLocks()) staleLocks.add(lock);
      // The recovery starts after the stop is complete: a new server for Mongo, a new writer for git and SQLite
      const recoverStart = performance.now();
      if (server !== undefined) {
        server = await startMongo(mongoBin as string, mongoPath, port);
      }
      const after = await startWriter(place, 200 + trial, 1, `after${String(trial)}`).done.catch((error: unknown) => {
        writeAfterError = String(error);
        return undefined;
      });
      if (after === undefined || after.errors > 0) {
        writeAfter = false;
        if (writeAfterError === "") writeAfterError = after?.error ?? "no result";
        // The manual step: remove the locks, then write again
        ops.clearLocks();
        const again = await startWriter(place, 300 + trial, 1, `again${String(trial)}`).done;
        if (again === undefined || again.errors > 0) throw new Error(`A write after the removal of the locks failed: ${again?.error ?? "no result"}`);
      } else {
        recoveries.push(performance.now() - recoverStart);
      }
      acknowledged += acks.length;
      lost += await ops.missing(acks);
    }
    log(`${arm} ${String(events)}: ${String(crashTrials)} stops, ${String(lost)} of ${String(acknowledged)} acknowledged writes lost`);

    return {
      format: COMPARE_FORMAT,
      arm,
      events,
      records: recordsOf(events),
      runner,
      platform: `${process.platform} ${process.arch}`,
      cpu: cpus()[0]?.model.trim() ?? "unknown",
      node: process.version,
      store,
      buildMs,
      sequential: {
        ...latencyOf(sequential.ms),
        startsPerWrite: sequential.ms.length === 0 ? 0 : Math.round((sequential.starts / sequential.ms.length) * 10) / 10,
        writerRss: sequential.rss,
        serverRss,
      },
      concurrent: {
        writers,
        writes: writers * writerWrites,
        errors: concurrentErrors,
        error: results.find((each) => each.error !== "")?.error ?? "",
        wallMs: concurrentWall,
        // The writes each second count from the first write to the last acknowledgement of each writer, not its start
        perSecond: good / (Math.max(...results.map((each) => each.wallMs)) / 1000),
        latency: latencyOf(results.flatMap((each) => each.ms)),
      },
      history: {
        queries: historyQueries,
        p50: median(historyMs),
        max: Math.max(...historyMs),
        eventsPerRecord: median(historyCounts),
      },
      backup,
      crash: {
        stopped: arm === "mongo" ? "server" : "writer",
        acknowledged,
        lost,
        staleLocks: [...staleLocks],
        writeAfter,
        writeAfterError,
        recoveryMs: recoveries.length === 0 ? Number.NaN : median(recoveries),
      },
    };
  } finally {
    await server?.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** This function writes a line of progress to the standard error. */
function log(text: string): void {
  process.stderr.write(`${new Date().toISOString()} ${text}\n`);
}

mkdirSync(recordsDir, { recursive: true });
const records: CompareRecord[] = [];
for (const events of rungs) {
  for (const arm of arms as Arm[]) {
    const record = await measure(arm, events);
    records.push(record);
    writeFileSync(join(recordsDir, `compare-${arm}-${String(events)}.json`), `${JSON.stringify(record, null, 2)}\n`);
  }
}
const table = `### The store comparison on ${runner}\n\n${records[0]?.platform ?? ""}, ${records[0]?.cpu ?? ""}, Node.js ${process.version}\n\n${compareTable(records)}\n`;
process.stdout.write(table);
const summary = process.env["GITHUB_STEP_SUMMARY"];
if (summary !== undefined) appendFileSync(summary, table);
