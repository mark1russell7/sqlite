// The lock of the growth gate. Each test is a probe of one class of bug: a lock that fails a good run, a lock that
// passes a growth above its claim, or a lock that passes a run with no read.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { GROWTH_CLASSES, MEASURE_GROWTH, MEASURES, RUNG_EVENTS, SCALE_FORMAT, spaceOf, type Measure, type ScaleRecord } from "./shared.ts";
import { growthOf, lockFailure, MEASURE_LOCK, type LockInput, plannedRungs } from "./verdict.ts";

interface GoodStep {
  readonly from: number;
  readonly to: number;
  readonly low: number;
  readonly median: number;
  readonly high: number;
  readonly coverage: number;
}

interface GoodRun {
  readonly run: number;
  readonly measures: readonly { readonly measure: Measure; readonly outcome: LockInput["outcome"]; readonly steps: readonly GoodStep[] }[];
}

const { runs } = JSON.parse(readFileSync(new URL("good-runs.json", import.meta.url), "utf8")) as { runs: readonly GoodRun[] };

/** This function gives the records of a run in which one measure takes `cost(events, runner)` ms. */
function recordsOf(measure: Measure, cost: (events: number, runner: number) => number, runners = 6): ScaleRecord[] {
  return Array.from({ length: runners }, (_, runner) => runner).flatMap((runner) =>
    RUNG_EVENTS.map((events): ScaleRecord => {
      const value = cost(events, runner);
      return {
        format: SCALE_FORMAT,
        events,
        job: String(runner),
        runner: `runner-${String(runner)}`,
        commit: "0",
        at: "2026-12-22T00:00:00Z",
        node: "v24",
        sqlite: "3",
        cpu: "a model",
        built: { events, ms: 1, rate: 1, bytes: 1 },
        measures: [{ measure, unit: "ms", rounds: [{ round: 0, a: value, b: value }], median: value }],
        skipped: [],
        real: [],
        synthetic: [],
      };
    }),
  );
}

const failureOf = (measure: Measure, cost: (events: number, runner: number) => number, runners?: number): string | undefined => lockFailure(growthOf(recordsOf(measure, cost, runners), measure));

/** This function gives the worst value of a step in the good runs plus the spread of its values. */
function limitOf(measure: Measure, side: "high" | "median"): number {
  const steps = runs.flatMap((run) => run.measures.filter((each) => each.measure === measure).flatMap((each) => each.steps));
  const limits = [...new Set(steps.map((each) => each.from))].map((from) => {
    const values = steps.filter((each) => each.from === from).map((each) => each[side]);
    return 2 * Math.max(...values) - Math.min(...values);
  });
  return Math.max(...limits);
}

describe("the lock of the growth gate", () => {
  it("passes each of the 6 good full runs", () => {
    expect(runs).toHaveLength(6);
    for (const { run, measures } of runs) {
      expect(measures.map(({ measure }) => measure)).toEqual([...MEASURES]);
      for (const each of measures) {
        const failure = lockFailure({ ...each, maxGrowth: GROWTH_CLASSES[MEASURE_GROWTH[each.measure]].maxGrowth, reason: "the interval" });
        expect(failure, `${each.measure} of the run ${String(run)}`).toBeUndefined();
      }
    }
  });

  it("locks a value only when the worst good run plus the spread is under the claim", () => {
    for (const measure of MEASURES) {
      const { maxGrowth } = GROWTH_CLASSES[MEASURE_GROWTH[measure]];
      if (MEASURE_LOCK[measure] === "interval") expect(limitOf(measure, "high"), measure).toBeLessThan(maxGrowth);
      else {
        expect(limitOf(measure, "median"), measure).toBeLessThan(maxGrowth);
        // the rule `median` is only for a measure that the rule `interval` cannot lock
        expect(limitOf(measure, "high"), measure).toBeGreaterThan(maxGrowth);
      }
    }
  });

  it("fails each measure that grows faster than its class", () => {
    for (const measure of MEASURES) {
      const flat = MEASURE_GROWTH[measure] === "flat";
      const good = (events: number, runner: number): number => (flat ? 5 + runner : events * (1 + runner));
      // the square root for a flat cost, and n to the power 1.5 for a linear cost
      const bad = (events: number, runner: number): number => good(events, runner) * Math.sqrt(events);
      expect(failureOf(measure, good), measure).toBeUndefined();
      expect(failureOf(measure, bad), measure).toMatch(/above the claim/);
    }
  });

  it("passes one slow runner only for a measure with the rule median", () => {
    const slow = (events: number, runner: number): number => (runner === 0 && events === 1e6 ? 40 : 5);
    expect(growthOf(recordsOf("append", slow), "append").outcome).toBe("cannot decide");
    expect(failureOf("append", slow)).toBeUndefined();
    expect(failureOf("open", slow)).toMatch(/across the claim/);
  });

  it("fails a median above the claim when the interval is across it", () => {
    const most = (events: number, runner: number): number => (runner < 2 ? 5 : 5 * Math.sqrt(events));
    expect(growthOf(recordsOf("append", most), "append").outcome).toBe("cannot decide");
    expect(failureOf("append", most)).toMatch(/^The median growth of the step 1,000 to 10,000 is 3\.16 times, not under the claim of 2\.00 times\.$/);
  });

  it("fails a run with a planned rung that has no value of the measure", () => {
    const good = recordsOf("append", () => 5);
    // Each runner skipped the measure at one rung, so its record has no value of it
    for (const events of RUNG_EVENTS) {
      const skipped = good.map((record) => (record.events === events ? { ...record, measures: [] } : record));
      expect(lockFailure(growthOf(skipped, "append"))).toBe(`The records give no value of the measure at ${events.toLocaleString("en-US")} events.`);
    }
    // No job got to its last rung, so that rung has no record
    const stopped = good.filter((record) => record.events < 1e7).map((record) => ({ ...record, planned: RUNG_EVENTS }));
    expect(plannedRungs(stopped)).toEqual(RUNG_EVENTS);
    expect(lockFailure(growthOf(stopped, "append"))).toMatch(/at 10,000,000 events/);
  });

  it("fails a run with too few runners and a run with no value", () => {
    for (const measure of ["append", "open"] as const) {
      expect(failureOf(measure, () => 5, 3), measure).toMatch(/coverage/);
      expect(lockFailure(growthOf([], measure)), measure).toMatch(/A growth needs 2 rungs or more/);
    }
  });
});

describe("the free space of a rung", () => {
  it("is two times the file that the rung before tells, and a reserve", () => {
    const file = 1e7 * 1400;
    expect(spaceOf(1e7, { events: 1e6, bytes: 1e6 * 1400 })).toBe(2 * file + 512 * 2 ** 20);
    expect(spaceOf(1e3, undefined)).toBeGreaterThan(2 * 1e3 * 1400);
  });
});
