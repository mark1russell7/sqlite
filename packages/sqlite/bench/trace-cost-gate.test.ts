// The read of the trace-cost gate, on seeded records with a known ratio. Each test is a probe of one class of bug: a
// gate that passes a cost above the claim, a gate that blocks no cost, a margin above the claim, records of one job
// that go to another job, or an error line that gives the claim as a measure.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { firstArm, readGateRecord, type GateRecord, type PairedTime } from "@mark1russell7/rigor-bench";
import { mulberry32, seedOf } from "@mark1russell7/rigor-generators";
import { describe, expect, it } from "vitest";
import {
  CHECKPOINT_CLAIM,
  checkpointRead,
  MIN_TRACE_JOBS,
  missingRecords,
  SDK_CLAIM_CASES,
  SDK_STEPS,
  sdkCost,
  sdkCostText,
  sdkMargins,
  sdkRead,
  TRACE_CASES,
  TRACE_CLAIM,
  TRACE_ROUNDS,
  TRACE_SDK_ROUNDS,
  traceCostRead,
  traceJobs,
  traceMargin,
  verdictLine,
  verdictRecordCases,
  type CheckpointRecordLine,
  type SdkRecordLine,
  type TraceRecordLine,
} from "./trace-cost-gate.ts";

/** This function gives the record lines of `jobs` jobs with the trace at `ratio`, and a noise of `noise` on a log scale. */
function lines(jobs: number, ratio: number, noise: number, seed: string): TraceRecordLine[] {
  const random = mulberry32(seedOf(seed));
  const jitter = (): number => Math.exp((random() - 0.5) * 2 * noise);
  const out: TraceRecordLine[] = [];
  for (let job = 1; job <= jobs; job++) {
    for (let round = 0; round < TRACE_ROUNDS; round++) {
      const global = (job - 1) * TRACE_ROUNDS + round;
      for (const [offset, name] of TRACE_CASES.entries()) {
        const base: Omit<PairedTime, "a" | "b"> = { case: name, round: global, first: firstArm(global, offset) };
        out.push({ record: "pair", job: String(job), pair: "trace", ...base, a: 4 * jitter(), b: 4 * ratio * jitter() });
        out.push({ record: "pair", job: String(job), pair: "aa", ...base, a: 4 * jitter(), b: 4 * jitter() });
      }
    }
  }
  return out;
}

describe("traceMargin", () => {
  it("reads a ratio above 1 and at most the claim, and refuses each other text", () => {
    expect(traceMargin(undefined)).toBeUndefined();
    expect(traceMargin(" ")).toBeUndefined();
    expect(traceMargin("1.01")).toBeCloseTo(Math.log(1.01), 12);
    expect(traceMargin(String(TRACE_CLAIM))).toBeCloseTo(Math.log(TRACE_CLAIM), 12);
    for (const text of ["1", "0.99", "1.021", "1.5", "two", "NaN"]) expect(() => traceMargin(text)).toThrow(RangeError);
  });
});

describe("traceCostRead", () => {
  it("passes a trace with no cost and blocks a trace that adds 10 %, at the margin of the claim", () => {
    const margin = traceMargin(String(TRACE_CLAIM));
    const free = traceCostRead(traceJobs(lines(MIN_TRACE_JOBS, 1, 0.002, "free")), margin);
    expect(free.gate?.outcome).toBe("pass");
    const costly = traceCostRead(traceJobs(lines(MIN_TRACE_JOBS, 1.1, 0.002, "costly")), margin);
    expect(costly.gate?.outcome).toBe("block");
    expect([...(costly.gate?.blocks ?? [])].sort()).toEqual([...TRACE_CASES].sort());
  });

  it("only reports with no margin, and gives the run limit of 5 jobs or more", () => {
    const four = traceCostRead(traceJobs(lines(4, 1.005, 0.002, "four")), undefined);
    expect(four.gate).toBeUndefined();
    expect(four.derived).toBeUndefined();
    expect(four.ratios).toHaveLength(4 * TRACE_CASES.length);
    const five = traceCostRead(traceJobs(lines(MIN_TRACE_JOBS, 1.005, 0.002, "five")), undefined);
    expect(five.derived?.values).toHaveLength(MIN_TRACE_JOBS);
    expect(Math.exp(five.derived?.limit ?? Number.NaN)).toBeGreaterThan(1.005);
    expect(Math.exp(five.derived?.limit ?? Number.NaN)).toBeLessThan(TRACE_CLAIM);
  });

  it("keeps the records of each job apart, and leaves out each line that is not a record of a pair", () => {
    const jobs = traceJobs([...lines(2, 1, 0.002, "apart"), { record: "env", job: "1" }, { record: "calls", job: "2", case: "get", round: 0, calls: 9 }, null, "text"]);
    expect(jobs.map((job) => [job.job, job.candidate.length, job.aa.length])).toEqual([
      ["1", TRACE_ROUNDS * TRACE_CASES.length, TRACE_ROUNDS * TRACE_CASES.length],
      ["2", TRACE_ROUNDS * TRACE_CASES.length, TRACE_ROUNDS * TRACE_CASES.length],
    ]);
  });
});

describe("verdictLine", () => {
  const margin = traceMargin("1.0165");

  it("gives no line for a verdict that passes", () => {
    const read = traceCostRead(traceJobs(lines(MIN_TRACE_JOBS, 1, 0.002, "line pass")), margin);
    expect(read.gate && verdictLine(read.gate, "cost", "trace / no trace")).toBeUndefined();
  });

  it("counts each case, and gives the measured ratios and the limit of each case that is beyond", () => {
    const read = traceCostRead(traceJobs(lines(MIN_TRACE_JOBS, 1.1, 0, "line block")), margin);
    const line = read.gate && verdictLine(read.gate, "cost", "trace / no trace");
    expect(line?.level).toBe("error");
    expect(line?.total).toBe(TRACE_CASES.length);
    expect([...(line?.blocks.cases ?? [])].sort()).toEqual([...TRACE_CASES].sort());
    expect(line?.text).toContain("block for 2 of 2 cases");
    expect(line?.text).toContain("ratio trace / no trace");
    for (const name of TRACE_CASES) expect(line?.text).toContain(`${name} measured 1.1000 over 5 jobs, limit 1.0165`);
  });

  it("leaves out the numbers of a case that passes, and tells a case with no measure", () => {
    const one = lines(MIN_TRACE_JOBS, 1, 0, "line one").map((item) => (item.pair === "trace" && item.case === "get" ? { ...item, b: item.b * (item.job === "1" ? 1.2 : 1.1) } : item));
    const read = traceCostRead(traceJobs(one), margin);
    const line = read.gate && verdictLine(read.gate, "cost", "trace / no trace");
    expect(line?.blocks.cases).toEqual(["get"]);
    expect(line?.text).toContain("get measured 1.1000 to 1.2000 over 5 jobs, limit 1.0165");
    expect(line?.text).not.toContain("all measured");
    // With no A/A pair, the verdict has no measure
    const none = traceCostRead(traceJobs(lines(MIN_TRACE_JOBS, 1, 0, "line none").filter((item) => item.pair === "trace")), margin);
    const empty = none.gate && verdictLine(none.gate, "cost", "trace / no trace");
    expect(empty?.outcome).toBe("no read");
    expect(empty?.text).toContain("get has no measure, limit 1.0165");
  });
});

/** This function gives the records with an SDK of `jobs` jobs. The function `ratioOf` gives the ratio of each step. */
function sdkLines(jobs: number, ratioOf: (step: string) => number, noise: number, seed: string): SdkRecordLine[] {
  const random = mulberry32(seedOf(seed));
  const jitter = (): number => Math.exp((random() - 0.5) * 2 * noise);
  const out: SdkRecordLine[] = [];
  for (let job = 1; job <= jobs; job++) {
    for (let round = 0; round < TRACE_SDK_ROUNDS; round++) {
      const global = (job - 1) * TRACE_ROUNDS + round;
      for (const { from, to, cases } of SDK_STEPS) {
        for (const name of cases) {
          const facts = { record: "sdk", job: String(job), from, to, calls: 2000, case: name, round: global, first: firstArm(global, TRACE_CASES.indexOf(name)) } as const;
          out.push({ ...facts, pair: "trace", a: 10 * jitter(), b: 10 * ratioOf(`${from}>${to}`) * jitter() });
          out.push({ ...facts, pair: "aa", a: 10 * jitter(), b: 10 * jitter() });
        }
      }
    }
  }
  return out;
}

/** The limits of the tests: a span has a large limit, and the own part of this package has a small limit. */
const LIMITS = JSON.stringify({ "span get": 2.3, "span all": 1.7, "own get": 1.1, "own all": 1.1 });

describe("sdkCost", () => {
  it("gives the median ratio and the nanoseconds of each step and case, and leaves out each other line", () => {
    const base = { record: "sdk", job: "1", pair: "trace", from: "none", to: "trace", case: "get", first: "a", a: 10, calls: 5000 };
    const records = [
      { ...base, round: 0, b: 15 },
      { ...base, round: 1, b: 16 },
      { ...base, job: "2", round: 2, b: 17 },
      { ...base, round: 0, case: "all", b: 12, calls: 1000 },
      { ...base, round: 0, from: "check", to: "span", b: 11 },
      { ...base, round: 0, pair: "aa", b: 99 },
      { ...base, round: 3, a: 0, b: 1 },
      { ...base, round: 3, from: "other", b: 99 },
      { record: "pair", job: "1", pair: "trace", case: "get", round: 0, first: "a", a: 10, b: 99 },
      null,
    ];
    expect(sdkCost(records)).toEqual([
      { from: "none", to: "trace", case: "get", ratio: 1.6, nanoseconds: 1200, rounds: 3 },
      { from: "none", to: "trace", case: "all", ratio: 1.2, nanoseconds: 2000, rounds: 1 },
      { from: "check", to: "span", case: "get", ratio: 1.1, nanoseconds: 200, rounds: 1 },
    ]);
    expect(sdkCostText(sdkCost(records.slice(3, 5)))).toBe("none to trace (all) 1.2000, 2000 ns; check to span (get) 1.1000, 200 ns");
  });
});

describe("sdkMargins", () => {
  it("reads one ratio above 1 for each case, and refuses each other text", () => {
    expect(sdkMargins(undefined)).toBeUndefined();
    expect(sdkMargins(" ")).toBeUndefined();
    expect(Object.keys(sdkMargins(LIMITS) ?? {}).sort()).toEqual([...SDK_CLAIM_CASES].sort());
    expect(sdkMargins(LIMITS)?.["own get"]).toBeCloseTo(Math.log(1.1), 12);
    const good = JSON.parse(LIMITS) as Record<string, unknown>;
    const { "own all": _left, ...three } = good;
    for (const bad of [three, { ...good, more: 2 }, { ...three, other: 1.1 }, { ...good, "own all": 1 }, { ...good, "own all": "1.1" }, null, 2]) {
      expect(() => sdkMargins(JSON.stringify(bad))).toThrow(RangeError);
    }
    expect(() => sdkMargins("{")).toThrow(RangeError);
  });
});

describe("sdkRead", () => {
  const good = (step: string): number => (step === "none>trace" ? 1.75 : step === "attributes>trace" ? 1.03 : 1.2);

  it("passes at the limits, and gives the run limit of each case with no limits", () => {
    expect(sdkRead(sdkLines(MIN_TRACE_JOBS, (step) => (step === "none>trace" ? 1.5 : good(step)), 0.01, "sdk good"), sdkMargins(LIMITS)).gate?.outcome).toBe("pass");
    const report = sdkRead(sdkLines(MIN_TRACE_JOBS, good, 0.01, "sdk report"), undefined);
    expect(report.gate).toBeUndefined();
    expect(Object.keys(report.derived).sort()).toEqual([...SDK_CLAIM_CASES].sort());
    expect(report.derived["own get"]).toBeGreaterThan(1.03);
    expect(report.derived["own get"]).toBeLessThan(1.06);
    expect(sdkRead(sdkLines(MIN_TRACE_JOBS - 1, good, 0.01, "sdk four"), undefined).derived).toEqual({});
  });

  it("blocks more work of this package in a span, also when the full cost of the span is below its limit", () => {
    const slow = sdkRead(sdkLines(MIN_TRACE_JOBS, (step) => (step === "attributes>trace" ? 1.2 : 1.5), 0.01, "sdk own"), sdkMargins(LIMITS));
    expect(slow.gate?.outcome).toBe("block");
    expect([...(slow.gate?.blocks ?? [])].sort()).toEqual(["own all", "own get"]);
    expect(slow.gate && verdictLine(slow.gate, "cost", "of a step")?.text).toMatch(/own get measured 1\.\d{4} to 1\.\d{4} over 5 jobs, limit 1\.1000/);
  });

  it("blocks a span that costs more than its limit", () => {
    const slow = sdkRead(sdkLines(MIN_TRACE_JOBS, (step) => (step === "none>trace" ? 2.6 : 1.03), 0.01, "sdk span"), sdkMargins(LIMITS));
    expect([...(slow.gate?.blocks ?? [])].sort()).toEqual(["span all", "span get"]);
  });
});

/** This function gives the record of the worker of checkpoints of each job, from the shares of the signals in a round. */
const checkpointLines = (...shares: number[]): CheckpointRecordLine[] => shares.map((share, index) => ({ record: "checkpoint", job: String(index + 1), roundMs: 0.2, signalMs: 0.2 * share }));

describe("checkpointRead", () => {
  it("passes shares below the claim, and blocks one job at the claim or above it", () => {
    const good = checkpointRead([...checkpointLines(0.002, 0.004), { record: "env", job: "1" }, null], ["1", "2"]);
    expect(good?.gate).toMatchObject({ case: "round", outcome: "within", limit: CHECKPOINT_CLAIM });
    expect(good?.gate.value).toBeCloseTo(0.004, 12);
    expect(good?.shares.map(({ job }) => job)).toEqual(["1", "2"]);
    for (const share of [CHECKPOINT_CLAIM * 1.001, 0.1]) expect(checkpointRead(checkpointLines(0.002, share, 0.002), [])?.gate.outcome).toBe("beyond");
  });

  it("gives no read with no record or with a job that has no record, and refuses a time that is not above 0", () => {
    expect(checkpointRead(lines(1, 1, 0, "no checkpoint"), [])).toBeUndefined();
    expect(checkpointRead(checkpointLines(0.002, 0.002), ["1", "2", "3"])).toBeUndefined();
    for (const bad of [{ signalMs: 0 }, { roundMs: Number.NaN }, { roundMs: undefined }]) expect(() => checkpointRead([{ ...checkpointLines(0.002)[0], ...bad }], [])).toThrow(RangeError);
  });
});

describe("verdictRecordCases", () => {
  it("gives the ratio of the worst job and the limit of each case, and no value for a case with no measure", () => {
    const margin = traceMargin("1.0165");
    const one = lines(MIN_TRACE_JOBS, 1, 0, "record one").map((item) => (item.pair === "trace" && item.case === "get" ? { ...item, b: item.b * (item.job === "1" ? 1.2 : 1.1) } : item));
    const cases = verdictRecordCases(traceCostRead(traceJobs(one), margin).gate!);
    expect(cases.map((item) => [item.case, item.outcome, item.unit])).toEqual([["all", "within", "ratio"], ["get", "beyond", "ratio"]]);
    expect(cases[1]?.value).toBeCloseTo(1.2, 9);
    expect(cases[1]?.limit).toBeCloseTo(1.0165, 9);
    const none = traceCostRead(traceJobs(lines(MIN_TRACE_JOBS, 1, 0, "record none").filter((item) => item.pair === "trace")), margin);
    expect(verdictRecordCases(none.gate!).map((item) => [item.outcome, "value" in item])).toEqual([["cannot decide", false], ["cannot decide", false]]);
  });
});

// Node.js 22 strips the types of TypeScript only with this flag
const NODE_FLAGS = Number(process.versions.node.split(".")[0]) >= 23 ? [] : ["--experimental-strip-types"];

/** This function starts the verdict of the script on record lines. It gives the exit code and the gate records that the script wrote. */
function verdictRun(records: readonly unknown[], keep: boolean, end = ""): { status: number | null; records: Record<string, GateRecord> } {
  const root = mkdtempSync(join(tmpdir(), "trace-cost-"));
  try {
    const jobs = join(root, "jobs");
    mkdirSync(jobs);
    writeFileSync(join(jobs, "records.jsonl"), records.map((record) => JSON.stringify(record)).join("\n") + end);
    const env: NodeJS.ProcessEnv = { ...process.env, TRACE_MARGIN: "1.0165", TRACE_SDK_LIMITS: LIMITS };
    // The outcome of a seeded run does not go into the summary or the records of the job that runs this test.
    delete env["GITHUB_STEP_SUMMARY"];
    delete env["GATE_RECORD_DIR"];
    if (keep) env["GATE_RECORD_DIR"] = join(root, "gate-records");
    const { status } = spawnSync(process.execPath, [...NODE_FLAGS, fileURLToPath(new URL("./trace-cost.ts", import.meta.url)), "verdict", jobs], { cwd: root, encoding: "utf8", env, timeout: 60_000 });
    const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".json"));
    return { status, records: Object.fromEntries(files.map((name) => [basename(name, ".json"), readGateRecord(JSON.parse(readFileSync(join(root, name), "utf8")))])) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("the gate records of the verdict", { timeout: 70_000 }, () => {
  const free = lines(MIN_TRACE_JOBS, 1, 0.002, "kept free");
  const sdkFree = sdkLines(MIN_TRACE_JOBS, (step) => (step === "none>trace" ? 1.5 : 1.03), 0.01, "kept sdk free");
  const checkpointFree = checkpointLines(...Array.from({ length: MIN_TRACE_JOBS }, () => 0.003));

  it("has one record for each gate, also for a pass", () => {
    const { status, records } = verdictRun([...free, ...sdkFree, ...checkpointFree], true);
    expect(status).toBe(0);
    expect(Object.keys(records).sort()).toEqual(["sqlite-checkpoint-cost", "sqlite-sdk-cost", "sqlite-trace-cost"]);
    for (const { outcome, enforced } of Object.values(records)) expect([outcome, enforced]).toEqual(["pass", true]);
    expect(records["sqlite-trace-cost"]?.cases.map((item) => item.case)).toEqual([...TRACE_CASES].sort());
    expect(records["sqlite-sdk-cost"]?.cases.map((item) => item.case)).toEqual([...SDK_CLAIM_CASES].sort());
  });

  it("keeps the record of a gate that blocks, and the run fails", () => {
    const { status, records } = verdictRun([...lines(MIN_TRACE_JOBS, 1.1, 0.002, "kept slow"), ...sdkFree, ...checkpointFree], true);
    expect(status).toBe(1);
    expect(records["sqlite-trace-cost"]?.outcome).toBe("block");
    expect(records["sqlite-sdk-cost"]?.outcome).toBe("pass");
  });

  it("keeps the record of the worker of checkpoints that blocks, and the run fails for it alone", () => {
    const { status, records } = verdictRun([...free, ...sdkFree, ...checkpointFree.slice(1), { ...checkpointFree[0], signalMs: 0.02 }], true);
    expect(status).toBe(1);
    expect(records["sqlite-checkpoint-cost"]).toMatchObject({ outcome: "block", enforced: true });
    expect(records["sqlite-trace-cost"]?.outcome).toBe("pass");
  });

  it.each([
    ["one job has no record of it", checkpointFree.slice(1)],
    ["one record of it has no time", [...checkpointFree.slice(1), { ...checkpointFree[0], roundMs: undefined }]],
  ])("keeps a no read of the worker of checkpoints and fails when %s, and the other gates keep their records", (_name, checkpoints) => {
    const { status, records } = verdictRun([...free, ...sdkFree, ...checkpoints], true);
    expect(status).toBe(1);
    expect(Object.fromEntries(Object.entries(records).map(([gate, record]) => [gate, record.outcome]))).toEqual({ "sqlite-checkpoint-cost": "no read", "sqlite-sdk-cost": "pass", "sqlite-trace-cost": "pass" });
  });

  it("keeps a no read when no job gave a record", () => {
    const { status, records } = verdictRun([], true);
    expect(status).toBe(1);
    expect(Object.fromEntries(Object.entries(records).map(([gate, record]) => [gate, record.outcome]))).toEqual({ "sqlite-checkpoint-cost": "no read", "sqlite-sdk-cost": "no read", "sqlite-trace-cost": "no read" });
  });

  it("keeps a no read when a job stopped in the middle of a line", () => {
    const { status, records } = verdictRun([...free, ...sdkFree], true, '\n{"record":"pa');
    expect(status).toBe(1);
    expect(Object.fromEntries(Object.entries(records).map(([gate, record]) => [gate, record.outcome]))).toEqual({ "sqlite-checkpoint-cost": "no read", "sqlite-sdk-cost": "no read", "sqlite-trace-cost": "no read" });
  });

  it("writes no record without the folder", () => {
    expect(verdictRun([...free, ...sdkFree, ...checkpointFree], false)).toEqual({ status: 0, records: {} });
  });

  it.each([
    ["no record with an SDK", [...free, ...checkpointFree]],
    ["one job with no record with an SDK", [...free, ...sdkFree.filter(({ job }) => job !== "2"), ...checkpointFree]],
    ["one job with no record at all", [...free, ...sdkFree, ...checkpointFree].filter(({ job }) => job !== "2")],
    ["one job with no pair of the case all", [...free.filter((line) => line.job !== "3" || line.case !== "all"), ...sdkFree, ...checkpointFree]],
  ])("fails for a run with %s", (_name, records) => {
    expect(verdictRun(records, false).status).toBe(1);
  });
});

describe("missingRecords", () => {
  const free = lines(MIN_TRACE_JOBS, 1, 0.002, "plan");
  const sdk = sdkLines(MIN_TRACE_JOBS, () => 1.03, 0.01, "plan sdk");

  it("gives nothing for a complete run, and for a run with no limits with an SDK", () => {
    expect(missingRecords([...free, ...sdk], true)).toEqual([]);
    expect(missingRecords(free, false)).toEqual([]);
  });

  it("names each part of the plan that has no record", () => {
    expect(missingRecords([...free.filter(({ job }) => job !== "1"), ...sdk], true)).toEqual([`The records have ${MIN_TRACE_JOBS - 1} jobs of ${MIN_TRACE_JOBS}.`]);
    expect(missingRecords(free.filter((line) => line.job !== "3" || line.pair !== "aa" || line.case !== "get"), false)).toEqual(["The job 3 has no pair of the case get."]);
    expect(missingRecords([...free, ...sdk.filter((line) => line.job !== "4" || line.to !== "call")], true)).toEqual(["The job 4 has no pair of the case get for the step none to call."]);
  });
});
