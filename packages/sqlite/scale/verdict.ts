/**
 * The growth verdict of each measure of the scale bench, and the rule that locks it. This module has no input and no
 * output, so its test replays the good runs of CI in it.
 */
import { type GrowthRound, type GrowthStep, growthVerdict } from "@mark1russell7/rigor-bench";
import { GROWTH_CLASSES, type GrowthClass, type Measure, MEASURE_GROWTH, type ScaleRecord } from "./shared.ts";

/** The level of the interval of each step. */
export const LEVEL = 0.95;

/** The outcome of a step or of a measure. */
export type Outcome = "within" | "beyond" | "cannot decide";

/** The verdict of one step, with the count of its runners and the outcome of the gate. */
export interface StepResult extends GrowthStep {
  readonly runners: number;
  /** The outcome of the gate: the outcome of `growthVerdict`, and `cannot decide` for a `within` with too few runners. */
  readonly result: Outcome;
}

/** The growth verdict of one measure. */
export interface MeasureGrowth {
  readonly measure: Measure;
  readonly class: GrowthClass;
  readonly maxGrowth: number;
  readonly outcome: Outcome;
  /** The reason of the outcome, in one sentence, with the numbers. */
  readonly reason: string;
  readonly steps: readonly StepResult[];
}

/** This function gives the text of a growth. */
export const times = (value: number): string => `${value.toFixed(2)} times`;
/** This function gives the text of a step of the ladder. */
export const step = (each: Pick<GrowthStep, "from" | "to">): string => `${each.from.toLocaleString("en-US")} to ${each.to.toLocaleString("en-US")}`;

/** This function gives the reason of the outcome of a measure. */
function reasonOf(outcome: Outcome, steps: readonly StepResult[], maxGrowth: number): string {
  const claim = `the claim of ${times(maxGrowth)}`;
  if (outcome === "within") {
    const top = steps.reduce((a, b) => (b.high > a.high ? b : a));
    return `Each step is under ${claim}. The highest end is ${times(top.high)}, at the step ${step(top)}.`;
  }
  const beyond = steps.find((each) => each.result === "beyond");
  if (beyond !== undefined) return `The step ${step(beyond)} grows ${times(beyond.low)} to ${times(beyond.high)}, above ${claim}.`;
  const open = steps.find((each) => each.result === "cannot decide") as StepResult;
  if (open.outcome === "within") return `The step ${step(open)} has ${open.runners} runners, and the coverage ${open.coverage.toFixed(3)} is under ${LEVEL}.`;
  return `The interval of the step ${step(open)} is ${times(open.low)} to ${times(open.high)}, across ${claim}.`;
}

/** This function gives the rungs of the plan of a run, from its records. A record with no plan gives its own rung. */
export function plannedRungs(records: readonly ScaleRecord[]): number[] {
  return [...new Set(records.flatMap((record) => record.planned ?? [record.events]))].sort((a, b) => a - b);
}

/**
 * This function gives the growth verdict of one measure from the records of a run. A rung of `planned` with no value has
 * no read, so the verdict is `cannot decide`: the steps next to it tell nothing about that rung.
 */
export function growthOf(records: readonly ScaleRecord[], measure: Measure, planned: readonly number[] = plannedRungs(records)): MeasureGrowth {
  const klass = MEASURE_GROWTH[measure];
  const { maxGrowth } = GROWTH_CLASSES[klass];
  const rounds: GrowthRound[] = records.flatMap((record) =>
    record.measures
      .filter((each) => each.measure === measure)
      .flatMap((each) => each.rounds.flatMap((round) => [round.a, round.b]).map((value) => ({ job: record.runner, size: record.events, value }))),
  );
  const noRead = (reason: string): MeasureGrowth => ({ measure, class: klass, maxGrowth, outcome: "cannot decide", reason, steps: [] });
  const sizes = new Set(rounds.map((round) => round.size)).size;
  if (sizes < 2) return noRead(`The records give ${sizes} rungs of the measure. A growth needs 2 rungs or more.`);
  const empty = planned.filter((events) => !rounds.some((round) => round.size === events));
  if (empty.length > 0) return noRead(`The records give no value of the measure at ${empty.map((events) => events.toLocaleString("en-US")).join(", ")} events.`);
  let steps: StepResult[];
  try {
    steps = growthVerdict(rounds, { maxGrowth, level: LEVEL }).steps.map((each): StepResult => ({
      ...each,
      runners: each.growths.length,
      result: each.outcome === "within" && each.coverage < LEVEL ? "cannot decide" : each.outcome,
    }));
  } catch (error) {
    // A value of 0 or a step that no runner gives both rungs of has no growth. That is no read, not a pass.
    if (error instanceof RangeError) return noRead(error.message);
    throw error;
  }
  const outcome: Outcome = steps.some((each) => each.result === "beyond") ? "beyond" : steps.every((each) => each.result === "within") ? "within" : "cannot decide";
  return { measure, class: klass, maxGrowth, outcome, reason: reasonOf(outcome, steps, maxGrowth), steps };
}

/**
 * The rule that locks a measure:
 * - `interval`: the measure must be `within`, so the high end of each interval is under the claim.
 * - `median`: the median growth of each step must be under the claim, with enough runners for the level. The interval is
 *   the range of 6 runners, thus one slow runner can put its high end above the claim. A growth that breaks the claim
 *   moves each runner, so it moves the median too.
 */
export type LockRule = "interval" | "median";

/**
 * The lock rule of each measure, from 6 full runs of good code (`good-runs.json`). A measure has the rule `interval` when
 * its worst high end plus the spread of the high ends stays under its claim. For `append`, `get` and `count`, that sum is
 * 8.5, 2.2 and 31.7 times: a lock on the interval fails 4 of the 6 good runs. For their medians, the sum is under the claim.
 */
export const MEASURE_LOCK: Readonly<Record<Measure, LockRule>> = {
  append: "median",
  "read-after": "interval",
  get: "median",
  open: "interval",
  migrate: "interval",
  count: "median",
  recovery: "interval",
  "quick-check": "interval",
};

/** The parts of the verdict of a measure that the lock reads. */
export type LockInput = Pick<MeasureGrowth, "measure" | "maxGrowth" | "outcome" | "reason"> & {
  readonly steps: readonly Pick<StepResult, "from" | "to" | "median" | "coverage">[];
};

/** This function gives the reason why the lock refuses a measure, or `undefined` when the measure holds its claim. */
export function lockFailure(growth: LockInput): string | undefined {
  if (growth.outcome === "within") return undefined;
  // A measure with no step has no read. That is not a pass.
  if (growth.outcome === "beyond" || growth.steps.length === 0 || MEASURE_LOCK[growth.measure] === "interval") return growth.reason;
  const few = growth.steps.find((each) => each.coverage < LEVEL);
  if (few !== undefined) return `The step ${step(few)} has too few runners: the coverage ${few.coverage.toFixed(3)} is under ${LEVEL}.`;
  const high = growth.steps.find((each) => !(each.median < growth.maxGrowth));
  if (high !== undefined) return `The median growth of the step ${step(high)} is ${times(high.median)}, not under the claim of ${times(growth.maxGrowth)}.`;
  return undefined;
}
