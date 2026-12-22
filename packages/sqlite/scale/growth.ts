/**
 * The growth gate of the scale bench (roadmap SQ-26): `node scale/growth.ts <folder> <out.json> [--report]`.
 *
 * Each job of `scale.yml` measures each rung on one runner. Thus a growth from one rung to the next comes from the values
 * of one computer, and the speed of the computer cancels. For each measure, `growthVerdict` of `@mark1russell7/rigor-bench`
 * gives the median growth over the runners at each step of 10 times the events, with its distribution-free interval. The
 * value of a runner at a rung is the median of the rounds of its two arms. The claim of a measure is its class in
 * `MEASURE_GROWTH`.
 *
 * - A step is `within` when the high end of its interval is under the claim, and `beyond` when the low end is above it.
 * - A step with too few runners for the level is `cannot decide`, unless it is `beyond`. Six runners give the coverage 0.969.
 * - The gate is locked: the script ends with the code 1 when a measure breaks its rule in `MEASURE_LOCK`. No read is not a pass.
 * - With `--report`, the script only reports. Use it for a run with fewer than 6 runners.
 *
 * The script writes the verdicts to `<out.json>` and a table to stdout.
 */
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { GROWTH_CLASSES, MEASURES, readRecords, type ScaleRecord } from "./shared.ts";
import { growthOf, LEVEL, lockFailure, MEASURE_LOCK, step, times } from "./verdict.ts";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { report: { type: "boolean", default: false } } });
const [folder, out] = positionals;
if (folder === undefined || out === undefined) throw new RangeError("The script needs <folder> and <out.json>.");
const lock = !values.report;

const records = readRecords(folder);

/** This function gives each runner with its CPU model and its rungs. A runner with two CPU models is not one computer. */
function runnersOf(all: readonly ScaleRecord[]): { readonly runner: string; readonly cpu: string; readonly rungs: readonly number[] }[] {
  const names = [...new Set(all.map((record) => record.runner))].sort();
  return names.map((runner) => {
    const own = all.filter((record) => record.runner === runner);
    const cpus = [...new Set(own.map((record) => record.cpu))];
    if (cpus.length !== 1) throw new Error(`The records of the runner ${runner} name ${cpus.length} CPU models: ${cpus.join(", ")}.`);
    return { runner, cpu: cpus[0] as string, rungs: own.map((record) => record.events).sort((a, b) => a - b) };
  });
}

const runners = runnersOf(records);
const measures = MEASURES.map((measure) => {
  const growth = growthOf(records, measure);
  return { ...growth, lock: MEASURE_LOCK[measure], failure: lockFailure(growth) };
});
const failed = measures.filter((each) => each.failure !== undefined);

writeFileSync(
  out,
  `${JSON.stringify(
    {
      format: "sqlite-scale-growth/1",
      level: LEVEL,
      lock,
      classes: GROWTH_CLASSES,
      commits: [...new Set(records.map((record) => record.commit))],
      runners,
      measures,
    },
    null,
    2,
  )}\n`,
);

const lines = [
  "## The scale bench: the growth of each measure on one runner",
  "",
  `${records.length} records of ${runners.length} runners. ${lock ? "The gate is locked: each measure must hold its rule." : "The gate only reports."}`,
  "",
  "| Runner | CPU model | Rungs |",
  "| --- | --- | --- |",
  ...runners.map((each) => `| ${each.runner} | ${each.cpu} | ${each.rungs.map((events) => events.toLocaleString("en-US")).join(", ")} |`),
  "",
  "| Measure | Claim | Step (events) | Runners | Median growth | Interval | Exponent | Verdict |",
  "| --- | --- | --- | ---: | ---: | --- | ---: | --- |",
  ...measures.flatMap((each) =>
    each.steps.length === 0
      ? [`| ${each.measure} | ${GROWTH_CLASSES[each.class].describe} | | | | | | ${each.outcome}: ${each.reason} |`]
      : each.steps.map(
          (one) =>
            `| ${each.measure} | ${GROWTH_CLASSES[each.class].describe} | ${step(one)} | ${one.runners} | ${times(one.median)} | ${one.low.toFixed(2)} to ${one.high.toFixed(2)} | ${one.exponent.toFixed(2)} | ${one.result} |`,
        ),
  ),
  "",
  ...measures.map((each) => `- **${each.measure}** (${each.outcome}, the rule ${each.lock} ${each.failure === undefined ? "holds" : "fails"}): ${each.failure ?? each.reason}`),
  "",
];
process.stdout.write(`${lines.join("\n")}\n`);
if (lock && failed.length > 0) {
  process.stderr.write(`The growth gate fails: ${failed.map((each) => `${each.measure}: ${each.failure}`).join(" ")}\n`);
  process.exitCode = 1;
}
