// The read of the trace-cost gate, on seeded records with a known ratio. Each test is a probe of one class of bug: a
// gate that passes a cost above the claim, a gate that blocks no cost, a margin above the claim, or records of one job
// that go to another job.

import { firstArm, type PairedTime } from "@mark1russell7/rigor-bench";
import { mulberry32, seedOf } from "@mark1russell7/rigor-generators";
import { describe, expect, it } from "vitest";
import { MIN_TRACE_JOBS, sdkCost, TRACE_CASES, TRACE_CLAIM, TRACE_ROUNDS, traceCostRead, traceJobs, traceMargin, type TraceRecordLine } from "./trace-cost-gate.ts";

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

describe("sdkCost", () => {
  it("gives the median ratio and the nanoseconds of a span for each case, and leaves out each other line", () => {
    const lines = [
      { record: "sdk", job: "1", case: "get", round: 0, first: "a", a: 10, b: 15, calls: 5000 },
      { record: "sdk", job: "1", case: "get", round: 1, first: "b", a: 10, b: 16, calls: 5000 },
      { record: "sdk", job: "2", case: "get", round: 2, first: "a", a: 10, b: 17, calls: 5000 },
      { record: "sdk", job: "1", case: "all", round: 0, first: "a", a: 10, b: 12, calls: 1000 },
      { record: "pair", job: "1", pair: "trace", case: "get", round: 0, first: "a", a: 10, b: 99 },
      { record: "sdk", job: "1", case: "get", round: 3, first: "a", a: 0, b: 1, calls: 10 },
      null,
    ];
    expect(sdkCost(lines)).toEqual([
      { case: "get", ratio: 1.6, nanoseconds: 1200, rounds: 3 },
      { case: "all", ratio: 1.2, nanoseconds: 2000, rounds: 1 },
    ]);
  });
});
