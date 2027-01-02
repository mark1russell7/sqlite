/**
 * The trace-cost gate (refer to `trace-cost-gate.ts` and roadmap SQ-30). The workflow `trace-cost.yml` starts it in CI only:
 * the times of a shared computer tell nothing.
 *
 * Usage:
 * - `node bench/trace-cost.ts measure <job> [rounds] [--flip]` starts a paired child for each case and round. It writes
 *   one JSON line for each record, then one line with the computer. With `--flip`, the trace of the candidate waits a
 *   tenth of the time of a read at each statement. The flip shows that the gate blocks a cost. Without `--flip`, the
 *   first rounds also start one child with an SDK for each step of `SDK_STEPS`. Each job starts one child for the worker
 *   of checkpoints. With `--flip`, each of its requests waits a tenth of a round.
 * - `node bench/trace-cost.ts verdict <folder>` reads each `records.jsonl` in the folder and its folders. The margin
 *   comes from the variable `TRACE_MARGIN`, a ratio above 1 and at most the claim 1.02. Without it, the read only
 *   reports, and it prints the margin of 5 jobs or more. The limits with an SDK come from the variable
 *   `TRACE_SDK_LIMITS`, a JSON object with a ratio for each case of `SDK_CLAIM_CASES`. Each of the three gates writes its
 *   gate record into the folder of the variable `GATE_RECORD_DIR`, also for a pass. Without the folder, it writes none.
 */
import { execFile } from "node:child_process";
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gateLine, gateRecord, gateRunPlace, writeGateLine, writeGateRecord, type GateRecordCase, type NotSlowerVerdict } from "@mark1russell7/rigor-bench";
import { benchEnv } from "@mark1russell7/rigor-bench/fresh";
import { CHECKPOINT_CLAIM, checkpointRead, type CheckpointRead, missingRecords, SDK_STEPS, sdkCost, sdkCostText, sdkMargins, sdkRead, TRACE_CASES, TRACE_CLAIM, TRACE_ROUNDS, TRACE_SDK_ROUNDS, TRACE_STEPS, traceCostRead, traceJobs, traceMargin, verdictLine, verdictRecordCases } from "./trace-cost-gate.ts";

const CHILD = fileURLToPath(new URL("./trace-cost-child.ts", import.meta.url));
const CHECKPOINT_CHILD = fileURLToPath(new URL("./checkpoint-cost-child.ts", import.meta.url));
const run = promisify(execFile);

/** This function writes one line to the standard output. */
function line(text: string): void {
  process.stdout.write(`${text}\n`);
}

/** This function gives the last line of a text that is a JSON object. */
function lastJson(stdout: string): Record<string, unknown> {
  const last = stdout.trim().split("\n").at(-1) ?? "";
  const value: unknown = JSON.parse(last);
  if (typeof value !== "object" || value === null) throw new Error(`A child gave no JSON object as its last line: ${JSON.stringify(last)}`);
  return value as Record<string, unknown>;
}

/** This function measures one job and prints its records. */
async function measure(job: string, rounds: number, flip: boolean): Promise<void> {
  const index = Number(job);
  if (!Number.isSafeInteger(index) || index < 1) throw new RangeError(`The job is a whole number of 1 or more, not ${job}.`);
  if (!Number.isSafeInteger(rounds) || rounds < 2 || rounds % 2 !== 0) throw new RangeError(`The rounds are an even whole number of 2 or more, not ${rounds}.`);
  for (let round = 0; round < rounds; round++) {
    // The rounds are global over the jobs, so the merged records have one record of each case and round
    const global = (index - 1) * rounds + round;
    for (const [offset, name] of TRACE_CASES.entries()) {
      const argv = [CHILD, "--case", name, "--round", String(global), "--offset", String(offset), "--steps", String(TRACE_STEPS)];
      const { stdout } = await run(process.execPath, flip ? [...argv, "--flip"] : argv, { maxBuffer: 1 << 20 });
      const records = lastJson(stdout);
      line(JSON.stringify({ record: "pair", job, pair: "trace", ...(records["candidate"] as object) }));
      line(JSON.stringify({ record: "pair", job, pair: "aa", ...(records["aa"] as object) }));
      line(JSON.stringify({ record: "calls", job, case: name, round: global, calls: records["calls"] }));
      if (flip || round >= TRACE_SDK_ROUNDS) continue;
      for (const { from, to, cases } of SDK_STEPS) {
        if (!cases.includes(name)) continue;
        const sdk = lastJson((await run(process.execPath, [...argv, "--from", from, "--to", to], { maxBuffer: 1 << 20 })).stdout);
        const facts = { record: "sdk", job, from, to, calls: sdk["calls"] };
        line(JSON.stringify({ ...facts, pair: "trace", ...(sdk["candidate"] as object) }));
        line(JSON.stringify({ ...facts, pair: "aa", ...(sdk["aa"] as object) }));
      }
    }
  }
  const { stdout } = await run(process.execPath, flip ? [CHECKPOINT_CHILD, "--flip"] : [CHECKPOINT_CHILD], { maxBuffer: 1 << 20 });
  line(JSON.stringify({ record: "checkpoint", job, ...lastJson(stdout) }));
  line(JSON.stringify({ record: "env", job, flip, env: benchEnv() }));
}

/** This function gives the parsed lines of each `records.jsonl` in a folder and its folders. */
function linesIn(folder: string): unknown[] {
  const lines: unknown[] = [];
  for (const entry of readdirSync(folder, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || entry.name !== "records.jsonl") continue;
    for (const text of readFileSync(join(entry.parentPath, entry.name), "utf8").split("\n")) {
      if (text.trim() !== "") lines.push(JSON.parse(text));
    }
  }
  return lines;
}

/** The id and the title of each gate. */
const TRACE_GATE = { id: "sqlite-trace-cost", title: "sqlite trace cost with no SDK" } as const;
const SDK_GATE = { id: "sqlite-sdk-cost", title: "sqlite span cost with an SDK" } as const;
const CHECKPOINT_GATE = { id: "sqlite-checkpoint-cost", title: "sqlite checkpoint signals with no SDK" } as const;

/** This function writes the record of a gate for a reader outside the job. A gate with no cases is a no read. */
function keepRecord(id: string, title: string, cases: readonly GateRecordCase[]): void {
  writeGateRecord(gateRecord({ gate: id, title, enforced: true, at: new Date(), ...gateRunPlace(process.env), cases }));
}

/** This function prints a verdict, writes its gate line and its gate record, and sets the exit code. */
function closeGate(id: string, name: string, gate: NotSlowerVerdict, title: string, ratio: string): void {
  for (const item of gate.cases) line(`${item.case}: ${item.outcome}. ${item.reason}`);
  writeGateLine(verdictLine(gate, title, ratio));
  keepRecord(id, title, verdictRecordCases(gate));
  line(`${name}: ${gate.outcome}. ${gate.reason}`);
  if (gate.outcome !== "pass") process.exitCode = 1;
}

/** This function reads the cost with an SDK, prints it and sets the exit code. */
function sdkVerdict(lines: readonly unknown[], summary: string | undefined): void {
  const costs = sdkCost(lines);
  const margins = sdkMargins(process.env["TRACE_SDK_LIMITS"]);
  if (costs.length === 0) {
    // The gate has limits and no measure, so its record is a no read. `planVerdict` then fails the run.
    if (margins !== undefined) keepRecord(SDK_GATE.id, SDK_GATE.title, []);
    return;
  }
  const rows = ["| Step | Case | Ratio | ns for each statement | Rounds |", "| --- | --- | --- | --- | --- |"];
  for (const item of costs) {
    line(JSON.stringify({ record: "sdk cost", ...item }));
    rows.push(`| ${item.from} to ${item.to} | ${item.case} | ${item.ratio.toFixed(4)} | ${item.nanoseconds.toFixed(0)} | ${item.rounds} |`);
  }
  const read = sdkRead(lines, margins);
  line(JSON.stringify({ record: "sdk run limit", derived: read.derived }));
  // A person reads the notice on the page of the run. A script reads it with one GraphQL request, with no log.
  line(`::notice title=sqlite span cost with an SDK::${sdkCostText(costs)}. The run limits of the jobs: ${JSON.stringify(read.derived)}.`);
  if (summary !== undefined) appendFileSync(summary, `The cost of a span with an SDK, by its steps:\n\n${rows.join("\n")}\n\nThe run limits of the jobs: ${JSON.stringify(read.derived)}.\n\n`);
  if (read.gate === undefined) {
    line("gate with an SDK: no limits, so the read only reports.");
    return;
  }
  closeGate(SDK_GATE.id, "gate with an SDK", read.gate, SDK_GATE.title, "of the time with the trace over its base");
}

/** This function reads the share of the signals in a round of the worker of checkpoints, prints it and sets the exit code. */
function checkpointVerdict(lines: readonly unknown[], jobs: readonly string[], summary: string | undefined): void {
  const { id, title } = CHECKPOINT_GATE;
  let read: CheckpointRead | undefined;
  let why = "a job gave no record of the worker of checkpoints";
  try {
    read = checkpointRead(lines, jobs);
  } catch (error) {
    // A bad record of this gate does not stop the other gates of the run
    why = String(error);
  }
  if (read === undefined) {
    // A gate with no measure is not a pass
    line(`::error title=${title}::No read: ${why}.`);
    keepRecord(id, title, []);
    process.exitCode = 1;
    return;
  }
  const percent = (share: number): string => `${(share * 100).toFixed(2)} %`;
  const text = `the signals take ${read.shares.map(({ job, share }) => `${percent(share)} (job ${job})`).join(", ")} of a round. The limit is ${percent(CHECKPOINT_CLAIM)}`;
  line(`checkpoint round: ${read.gate.outcome}. In a process with no SDK, ${text}.`);
  if (summary !== undefined) appendFileSync(summary, `The worker of checkpoints, in a process with no SDK: ${text}.\n\n`);
  writeGateLine(gateLine([{ case: read.gate.case, outcome: read.gate.outcome }], { title, enforced: true, reason: text }));
  keepRecord(id, title, [read.gate]);
  if (read.gate.outcome !== "within") process.exitCode = 1;
}

/** This function fails the run when a gate has limits and a record of the plan is missing. A flip makes no record with an SDK. */
function planVerdict(lines: readonly unknown[], margin: number | undefined): void {
  const limits = sdkMargins(process.env["TRACE_SDK_LIMITS"]);
  if (margin === undefined && limits === undefined) return;
  const flip = lines.some((each) => typeof each === "object" && each !== null && (each as { record?: unknown }).record === "env" && (each as { flip?: unknown }).flip === true);
  const missing = missingRecords(lines, limits !== undefined && !flip);
  if (missing.length === 0) return;
  for (const text of missing) line(text);
  line(`::error title=${TRACE_GATE.title}::The run has no read: ${missing.length} parts of the plan have no record. ${missing[0]}`);
  process.exitCode = 1;
}

/** This function reads the jobs of a folder against the margin, prints the read and sets the exit code. */
function verdict(folder: string): void {
  let lines: unknown[];
  try {
    lines = linesIn(folder);
  } catch (error) {
    // A job that stopped can leave half a line. The run then fails, and its records say no read.
    for (const { id, title } of [TRACE_GATE, SDK_GATE, CHECKPOINT_GATE]) keepRecord(id, title, []);
    throw error;
  }
  const jobs = traceJobs(lines);
  const margin = traceMargin(process.env["TRACE_MARGIN"]);
  const read = traceCostRead(jobs, margin);
  const summary = process.env["GITHUB_STEP_SUMMARY"];
  const rows = ["| Job | Case | Trace / no trace | A/A | Rounds |", "| --- | --- | --- | --- | --- |"];
  for (const item of read.ratios) {
    line(`job ${item.job}, ${item.case}: trace / no trace ${item.ratio.toFixed(4)}, A/A ${item.aaRatio?.toFixed(4) ?? "none"}, ${item.rounds} rounds`);
    rows.push(`| ${item.job} | ${item.case} | ${item.ratio.toFixed(4)} | ${item.aaRatio?.toFixed(4) ?? "none"} | ${item.rounds} |`);
  }
  planVerdict(lines, margin);
  sdkVerdict(lines, summary);
  checkpointVerdict(lines, jobs.map(({ job }) => job), summary);
  const derived = read.derived === undefined ? undefined : Math.exp(read.derived.limit);
  line(JSON.stringify({ record: "run limit", jobs: jobs.length, derived: read.derived, ratio: derived }));
  if (summary !== undefined) appendFileSync(summary, `${rows.join("\n")}\n\nThe run limit of ${jobs.length} jobs: ${derived?.toFixed(4) ?? "none (fewer than 5 jobs)"}. The claim: at most ${TRACE_CLAIM}.\n\n`);
  if (read.gate === undefined || margin === undefined) {
    const words = derived === undefined ? "fewer than 5 jobs give no margin" : `the jobs give the margin TRACE_MARGIN: "${derived.toFixed(4)}"`;
    line(`gate: no margin, so the read only reports: ${words}.`);
    if (derived !== undefined && derived > TRACE_CLAIM) {
      line(`::error title=Trace cost::The run limit ${derived.toFixed(4)} of ${jobs.length} jobs is above the claim ${TRACE_CLAIM}: the trace adds 2 % or more to a prepared read.`);
      process.exitCode = 1;
    }
    return;
  }
  closeGate(TRACE_GATE.id, "gate", read.gate, TRACE_GATE.title, "trace / no trace");
}

const [mode, first, second, third] = process.argv.slice(2);
if (mode === "measure" && first !== undefined) {
  const flip = second === "--flip" || third === "--flip";
  const rounds = second === undefined || second === "--flip" ? TRACE_ROUNDS : Number(second);
  await measure(first, rounds, flip);
} else if (mode === "verdict" && first !== undefined) verdict(first);
else throw new Error("Usage: node bench/trace-cost.ts measure <job> [rounds] [--flip] | verdict <folder>");
