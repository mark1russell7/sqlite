/**
 * The driver of the store comparison. The workflow `compare.yml` starts it in CI on a
 * Windows runner:
 * `node compare/run.ts --arms git,sqlite,sqlite-normal,mongo --events 10000,100000 --dir <folder> --records <folder>`.
 *
 * For each rung, the driver builds the store of each arm with a log of `n` events. Then the fresh runner of
 * `@mark1russell7/rigor-bench` times the cases of `CASES` with the child `arm.ts`:
 * - each arm, case and round has a fresh process
 * - the order of the arms and the first case turn in each round
 * - the base arm has a second copy, so each case has an A/A pair
 *
 * `--writes`, `--writer-writes` and `--history-queries` are the totals of one arm, and the rounds share them. A round has a
 * least count of each, so a small total gives more operations than its number.
 *
 * After the rounds, the driver stops a store process with no warning `--crash-trials` times for each arm: the writer for
 * git and SQLite, the server for Mongo. It counts the acknowledged writes that the store does not have.
 *
 * The times depend on the runner, so the comparison operates only in CI. The driver writes one record for each rung to
 * `<records>/compare-<n>.json`. The summary of the job gets the values, and each ratio with its interval.
 *
 * The ruleset of `main` asks for the check `Compare OK`, so a pull request that breaks the bench does not merge. No
 * measured time fails the check. An error that stops the driver fails it, and a step that does not end fails it.
 */
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { type FreshArm, freshRun } from "@mark1russell7/rigor-bench/fresh";
import { crashTrials, type CrashServer } from "./crash.ts";
import { type Arm, type ArmFacts, baseOf, CASES, COMPARE_FORMAT, type CompareRecord, compareReport, isArm, perRound, ratiosOf, recordsOf, roundsOf } from "./shared.ts";
import { armOps, freePort, type MongoServer, type Place, startMongo } from "./stores.ts";

const ARM = fileURLToPath(new URL("./arm.ts", import.meta.url));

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

const arms: Arm[] = String(values.arms)
  .split(",")
  .map((each) => {
    const arm = each.trim();
    if (!isArm(arm)) throw new RangeError(`Each arm must be one of git, sqlite, sqlite-normal and mongo, not ${arm}.`);
    return arm;
  });
if (new Set(arms).size !== arms.length) throw new RangeError(`Each arm comes one time, not ${values.arms}.`);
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
const base = baseOf(arms);
const rounds = roundsOf(arms.length);
const trials = count("crash-trials");
/** The operations of each child. The first write of a process is slow, so a median of 5 writes does not read it. */
const caseArgs = [
  "--writes",
  String(perRound(count("writes"), rounds, 5)),
  "--writers",
  String(count("writers")),
  "--writer-writes",
  String(perRound(count("writer-writes"), rounds, 5)),
  "--history-queries",
  String(perRound(count("history-queries"), rounds, 3)),
];
if (values.dir === undefined || values.records === undefined) throw new RangeError("The driver needs --dir <folder> and --records <folder>.");
const baseDir = values.dir;
const recordsDir = values.records;
const mongoBin = values["mongo-bin"] ?? process.env["MONGO_BIN"];
if (arms.includes("mongo") && mongoBin === undefined) throw new RangeError("The arm mongo needs --mongo-bin <folder of mongod> or MONGO_BIN.");

/** The store of one arm at one rung. */
interface Store {
  readonly place: Place;
  readonly version: string;
  readonly buildMs: number;
  readonly server: CrashServer | undefined;
}

/** This function writes a line of progress to the standard error. */
function log(text: string): void {
  process.stderr.write(`${new Date().toISOString()} ${text}\n`);
}

/** This function starts the server of the arm `mongo`, and adds its stop to `stops`. */
async function startServer(dir: string, stops: (() => Promise<void>)[]): Promise<{ readonly uri: string; readonly server: CrashServer }> {
  const port = await freePort();
  const start = async (): Promise<MongoServer> => await startMongo(mongoBin as string, join(dir, "db"), port);
  let current = await start();
  stops.push(async () => await current.stop());
  return {
    uri: current.uri,
    server: {
      current: () => current,
      async restart() {
        current = await start();
      },
    },
  };
}

/** This function builds the store of one arm in a new folder. */
async function build(arm: Arm, events: number, stops: (() => Promise<void>)[]): Promise<Store> {
  const dir = join(baseDir, `${arm}-${String(events)}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const mongo = arm === "mongo" ? await startServer(dir, stops) : undefined;
  const place: Place = { arm, dir, events, mongoUri: mongo?.uri };
  const start = performance.now();
  const version = await armOps(place).build();
  const buildMs = performance.now() - start;
  log(`${arm} ${String(events)}: built in ${(buildMs / 1000).toFixed(1)} s (${version})`);
  return { place, version, buildMs, server: mongo?.server };
}

/** This function gives the arm of the fresh runner for a store. */
function freshArm({ place }: Store): FreshArm {
  return {
    id: place.arm,
    command: [
      process.execPath,
      ...process.execArgv,
      ARM,
      "--arm",
      place.arm,
      "--dir",
      place.dir,
      "--events",
      String(place.events),
      ...caseArgs,
      ...(place.mongoUri === undefined ? [] : ["--mongo-uri", place.mongoUri]),
    ],
    ...(process.env["GITHUB_SHA"] === undefined ? {} : { commit: process.env["GITHUB_SHA"] }),
  };
}

/** This function measures all arms at one rung. */
async function measure(events: number): Promise<CompareRecord> {
  const stops: (() => Promise<void>)[] = [];
  try {
    const stores: Store[] = [];
    for (const arm of arms) stores.push(await build(arm, events, stops));
    const run = await freshRun({
      base: freshArm(stores.find((store) => store.place.arm === base) as Store),
      candidates: stores.filter((store) => store.place.arm !== base).map(freshArm),
      cases: [...CASES],
      rounds,
      order: "arms",
      firstCase: 0,
      warmUp: 1,
      timeoutMs: 600_000,
      overLimit: "skip",
    });
    log(`${String(events)}: ${String(rounds)} rounds of ${CASES.join(", ")}`);
    const facts: ArmFacts[] = [];
    for (const { place, version, buildMs, server } of stores) {
      const serverRss = await armOps(place).serverRss();
      const crash = await crashTrials(place, trials, server);
      log(`${place.arm} ${String(events)}: ${String(trials)} stops, ${String(crash.lost)} of ${String(crash.acknowledged)} acknowledged writes lost`);
      facts.push({ arm: place.arm, store: version, buildMs, serverRss, crash });
    }
    return {
      format: COMPARE_FORMAT,
      events,
      records: recordsOf(events),
      runner: values.runner ?? "local",
      commit: process.env["GITHUB_SHA"] ?? "local",
      at: new Date().toISOString(),
      platform: `${process.platform} ${process.arch}`,
      cpu: run.env.cpu,
      node: process.version,
      rounds,
      base,
      arms: facts,
      ratios: ratiosOf(run.pairs, base, arms),
      skipped: run.skipped,
      pairs: run.pairs,
    };
  } finally {
    for (const stop of stops) await stop();
    for (const arm of arms) rmSync(join(baseDir, `${arm}-${String(events)}`), { recursive: true, force: true, maxRetries: 5 });
  }
}

mkdirSync(recordsDir, { recursive: true });
const summary = process.env["GITHUB_STEP_SUMMARY"];
for (const events of rungs) {
  const record = await measure(events);
  writeFileSync(join(recordsDir, `compare-${String(events)}.json`), `${JSON.stringify(record, null, 2)}\n`);
  const report = compareReport(record);
  process.stdout.write(report);
  if (summary !== undefined) appendFileSync(summary, report);
}
