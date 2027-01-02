/**
 * The read of the trace-cost gate (roadmap SQ-30). It reads the time that the trace of `sqliteTrace()` adds to a
 * prepared read, in a process with no SDK of OpenTelemetry.
 *
 * Each job of CI starts a paired child (`trace-cost-child.ts`) for each case and round. The child gives two records.
 * The candidate pair has a connection with no trace and a connection with the trace. The A/A pair has two connections
 * with no trace.
 *
 * - Without a margin, the read only reports. It gives the ratio of each case in each job. With 5 jobs or more, it also
 *   gives the margin of the jobs. This margin is `runLimit()` over the worst log ratio of each job: the worst value plus
 *   the range.
 * - With a margin, the read gives the claim "the trace is not slower by more than the margin" of `notSlowerVerdict()`.
 * - The margin is at most the claim `TRACE_CLAIM`: the trace adds under 2 % to a prepared read.
 *
 * The first rounds of each job also start children with an SDK (`--from <level> --to <level>`). Each child compares two
 * neighbour levels of `TRACE_LEVELS`, so the steps tell where the time of a span goes. Two of the steps have a limit of
 * their own (`SDK_CLAIMS`), and `sdkRead` gives their verdict.
 *
 * Each job also measures the share of `checkpointTelemetry()` in a round of the worker of checkpoints, with no SDK
 * (`checkpoint-cost-child.ts`). `checkpointRead` holds the share of each job below `CHECKPOINT_CLAIM`.
 */
import { caseRatios, gateLine, notSlowerVerdict, runLimit, type GateLine, type GateRecordCase, type JobRecords, type NotSlowerVerdict, type PairedTime, type RunLimit } from "@mark1russell7/rigor-bench";
import { median } from "@mark1russell7/rigor-statistics";

/** The cases of the gate: a point read by the key, and a range read of 10 rows. */
export const TRACE_CASES = ["get", "all"] as const;

/** A case of the gate. */
export type TraceCase = (typeof TRACE_CASES)[number];

/** The count of events in the file of each child. */
export const TRACE_EVENTS = 10_000;

/** The time of one sample on the base, in milliseconds. The child sets the count of reads of a sample from it. */
export const TRACE_SAMPLE_MS = 10;

/** The steps of each child. Each step gives each source of each pair 2 samples. */
export const TRACE_STEPS = 10;

/** The rounds of each job: the last look of `GATE_LOOKS`. */
export const TRACE_ROUNDS = 48;

/** The rounds of each job that also start the children with an SDK. It is the first look of `GATE_LOOKS`. */
export const TRACE_SDK_ROUNDS = 12;

/** The fewest jobs that give a margin: the limit of a gate comes from 5 or more runs. */
export const MIN_TRACE_JOBS = 5;

/** The claim of the gate as a ratio: the trace with no SDK adds under 2 % to a prepared read. */
export const TRACE_CLAIM = 1.02;

/** The ratio of one case in one job: the time with the trace over the time with no trace. The A/A pair has a ratio too. */
export interface TraceRatio {
  readonly job: string;
  readonly case: string;
  readonly ratio: number;
  readonly aaRatio: number | undefined;
  readonly rounds: number;
}

/** The read of the gate over the jobs. */
export interface TraceRead {
  readonly ratios: readonly TraceRatio[];
  /** The margin that the jobs give, on a log scale. It is `undefined` with fewer than 5 jobs. */
  readonly derived: RunLimit | undefined;
  /** The verdict of the claim. It is `undefined` when the read has no margin. */
  readonly gate: NotSlowerVerdict | undefined;
}

/** One line of the records of a job: a record of the pair `trace` or of the pair `aa`. */
export interface TraceRecordLine extends PairedTime {
  readonly record: "pair";
  readonly job: string;
  readonly pair: "trace" | "aa";
}

/**
 * This function reads the margin of the gate from its text: a ratio above 1 and at most `TRACE_CLAIM`. It gives the
 * margin on a log scale. An empty text gives `undefined`: the read then only reports.
 *
 * @throws RangeError for a text that is not such a ratio. A margin above the claim does not hold the claim.
 */
export function traceMargin(text: string | undefined): number | undefined {
  if (text === undefined || text.trim() === "") return undefined;
  const ratio = Number(text);
  if (!(Number.isFinite(ratio) && ratio > 1 && ratio <= TRACE_CLAIM)) {
    throw new RangeError(`The margin is a ratio above 1 and at most the claim ${TRACE_CLAIM}, for example 1.01, not ${JSON.stringify(text)}.`);
  }
  return Math.log(ratio);
}

/** This function tells if a parsed line is a record of a pair. `caseRatios` checks each time again. */
export function isTraceRecordLine(line: unknown): line is TraceRecordLine {
  if (typeof line !== "object" || line === null) return false;
  const record = line as Readonly<Record<string, unknown>>;
  return record["record"] === "pair" && typeof record["job"] === "string" && (record["pair"] === "trace" || record["pair"] === "aa") && typeof record["round"] === "number";
}

/** This function gives the records of each job from the parsed lines of the record files. Other lines do not count. */
export function traceJobs(lines: readonly unknown[]): JobRecords[] {
  const jobs = new Map<string, { candidate: PairedTime[]; aa: PairedTime[] }>();
  for (const line of lines) {
    if (!isTraceRecordLine(line)) continue;
    const job = jobs.get(line.job) ?? { candidate: [], aa: [] };
    const time: PairedTime = { case: line.case, round: line.round, first: line.first, a: line.a, b: line.b };
    (line.pair === "trace" ? job.candidate : job.aa).push(time);
    jobs.set(line.job, job);
  }
  return [...jobs].map(([job, records]) => ({ job, ...records }));
}

/**
 * This function gives the read of the gate over the jobs.
 *
 * @param margin - The margin of the claim on a log scale, from `traceMargin`. Without it, the read only reports.
 */
export function traceCostRead(jobs: readonly JobRecords[], margin: number | undefined): TraceRead {
  const ratios: TraceRatio[] = [];
  for (const job of jobs) {
    const aa = new Map(caseRatios(job.aa).map((item) => [item.case, item.ratio]));
    for (const item of caseRatios(job.candidate)) ratios.push({ job: job.job, case: item.case, ratio: item.ratio, aaRatio: aa.get(item.case), rounds: item.rounds });
  }
  let derived: RunLimit | undefined;
  if (jobs.length >= MIN_TRACE_JOBS) {
    const worst = jobs.map((job) => Math.max(...ratios.filter((item) => item.job === job.job).map((item) => Math.log(item.ratio))));
    derived = runLimit(worst, { digits: 4 });
  }
  const gate = margin === undefined ? undefined : notSlowerVerdict(jobs, { margin });
  return { ratios, derived, gate };
}

/**
 * The levels of the trace of a statement in a process with an SDK. Each level adds one part of the work to the level
 * before it.
 *
 * - `none`: a connection with no trace. The statement has the methods of the driver.
 * - `call`: the wrapped methods of the statement, with a trace that gives no span.
 * - `check`: the read of the active context, and the check that its span records.
 * - `span`: the start and the end of a span with no attribute.
 * - `attributes`: the attributes of `sqliteTrace()` on that span, as one constant object.
 * - `trace`: `sqliteTrace()`.
 *
 * Thus `attributes` is the least code that makes the span of `sqliteTrace()`. The step from it to `trace` is the time
 * that this package adds to the time of the SDK.
 */
export const TRACE_LEVELS = ["none", "call", "check", "span", "attributes", "trace"] as const;

/** A level of the trace of a statement. */
export type TraceLevel = (typeof TRACE_LEVELS)[number];

/** One step of the cost with an SDK: the level of the base, the level of the candidate and the cases. */
export interface SdkStep {
  readonly from: TraceLevel;
  readonly to: TraceLevel;
  readonly cases: readonly TraceCase[];
}

/** The steps that each job measures. The point read shows the parts, because its own time is the smallest. */
export const SDK_STEPS: readonly SdkStep[] = [
  { from: "none", to: "trace", cases: TRACE_CASES },
  { from: "none", to: "call", cases: ["get"] },
  { from: "call", to: "check", cases: ["get"] },
  { from: "check", to: "span", cases: ["get"] },
  { from: "span", to: "attributes", cases: ["get"] },
  { from: "attributes", to: "trace", cases: TRACE_CASES },
];

/**
 * The steps that have a limit, by the first word of their case in the verdict.
 *
 * - `span`: the time of a statement with a span, over the time with no trace.
 * - `own`: the time of a statement with `sqliteTrace()`, over the time with a span that the bench makes by hand. The
 *   two sides have the cost of the SDK, so this ratio does not follow the CPU model as `span` does.
 */
export const SDK_CLAIMS = { span: "none>trace", own: "attributes>trace" } as const;

/** The cases of the verdict with an SDK, for example `span get`. */
export const SDK_CLAIM_CASES: readonly string[] = Object.keys(SDK_CLAIMS).flatMap((claim) => TRACE_CASES.map((name) => `${claim} ${name}`));

/** One line of the records of a job with an SDK: a record of the two levels, or of two connections of the level `from`. */
export interface SdkRecordLine extends PairedTime {
  readonly record: "sdk";
  readonly job: string;
  readonly pair: "trace" | "aa";
  readonly from: TraceLevel;
  readonly to: TraceLevel;
  /** The count of statements of one sample. */
  readonly calls: number;
}

/** This function tells if a parsed line is a record with an SDK that has good times. */
export function isSdkRecordLine(line: unknown): line is SdkRecordLine {
  if (typeof line !== "object" || line === null) return false;
  const record = line as Readonly<Record<string, unknown>>;
  const levels: readonly unknown[] = TRACE_LEVELS;
  if (record["record"] !== "sdk" || typeof record["job"] !== "string" || typeof record["case"] !== "string") return false;
  if ((record["pair"] !== "trace" && record["pair"] !== "aa") || !levels.includes(record["from"]) || !levels.includes(record["to"])) return false;
  return [record["a"], record["b"], record["calls"]].every((value) => typeof value === "number" && value > 0);
}

/** The cost of one step with an SDK in one case, over all jobs. */
export interface SdkCost {
  readonly from: TraceLevel;
  readonly to: TraceLevel;
  readonly case: string;
  /** The median ratio of the time of the level `to` over the time of the level `from`. */
  readonly ratio: number;
  /** The median time that the step adds to one statement, in nanoseconds. */
  readonly nanoseconds: number;
  readonly rounds: number;
}

/** This function gives the cost of each step and case with an SDK, from the lines `sdk` of the records. */
export function sdkCost(lines: readonly unknown[]): SdkCost[] {
  const steps = new Map<string, { readonly first: SdkRecordLine; readonly ratios: number[]; readonly nanoseconds: number[] }>();
  for (const line of lines) {
    if (!isSdkRecordLine(line) || line.pair !== "trace") continue;
    const key = `${line.from}>${line.to} ${line.case}`;
    const step = steps.get(key) ?? { first: line, ratios: [], nanoseconds: [] };
    step.ratios.push(line.b / line.a);
    step.nanoseconds.push(((line.b - line.a) / line.calls) * 1e6);
    steps.set(key, step);
  }
  return [...steps.values()].map(({ first, ratios, nanoseconds }) => ({
    from: first.from,
    to: first.to,
    case: first.case,
    ratio: median(ratios),
    nanoseconds: median(nanoseconds),
    rounds: ratios.length,
  }));
}

/** This function gives the records of each job for the verdict with an SDK. Each case is a case of `SDK_CLAIM_CASES`. */
export function sdkJobs(lines: readonly unknown[]): JobRecords[] {
  const jobs = new Map<string, { candidate: PairedTime[]; aa: PairedTime[] }>();
  for (const line of lines) {
    if (!isSdkRecordLine(line)) continue;
    const claim = Object.entries(SDK_CLAIMS).find(([, step]) => step === `${line.from}>${line.to}`)?.[0];
    if (claim === undefined) continue;
    const job = jobs.get(line.job) ?? { candidate: [], aa: [] };
    (line.pair === "trace" ? job.candidate : job.aa).push({ case: `${claim} ${line.case}`, round: line.round, first: line.first, a: line.a, b: line.b });
    jobs.set(line.job, job);
  }
  return [...jobs].map(([job, records]) => ({ job, ...records }));
}

/**
 * This function reads the limits of the verdict with an SDK from their JSON text, for example
 * `{"span get":2.3,"span all":1.7,"own get":1.1,"own all":1.1}`. An empty text gives `undefined`: the read then only
 * reports.
 *
 * @throws RangeError for a text that does not give one ratio above 1 to each case of `SDK_CLAIM_CASES`.
 */
export function sdkMargins(text: string | undefined): Readonly<Record<string, number>> | undefined {
  if (text === undefined || text.trim() === "") return undefined;
  const wrong = (): RangeError => new RangeError(`The limits with an SDK are a JSON object with one ratio above 1 for each of ${SDK_CLAIM_CASES.join(", ")}, not ${text}.`);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw wrong();
  }
  if (typeof value !== "object" || value === null) throw wrong();
  const limits = value as Readonly<Record<string, unknown>>;
  if (Object.keys(limits).length !== SDK_CLAIM_CASES.length) throw wrong();
  return Object.fromEntries(
    SDK_CLAIM_CASES.map((name) => {
      const ratio = limits[name];
      if (typeof ratio !== "number" || !Number.isFinite(ratio) || ratio <= 1) throw wrong();
      return [name, Math.log(ratio)];
    }),
  );
}

/** This function gives the cost of each step in one text, for a notice of the run: the ratio and the nanoseconds. */
export function sdkCostText(costs: readonly SdkCost[]): string {
  return costs.map((item) => `${item.from} to ${item.to} (${item.case}) ${item.ratio.toFixed(4)}, ${item.nanoseconds.toFixed(0)} ns`).join("; ");
}

/** The read of the cost with an SDK over the jobs. */
export interface SdkRead {
  /** The limit of each case that the jobs give, as a ratio: the worst job plus the spread. It is empty with fewer than 5 jobs. */
  readonly derived: Readonly<Record<string, number>>;
  /** The verdict of the limits. It is `undefined` when the read has no limits. */
  readonly gate: NotSlowerVerdict | undefined;
}

/** This function gives the read of the cost with an SDK, with the limits of `sdkMargins` on a log scale. */
export function sdkRead(lines: readonly unknown[], margins: Readonly<Record<string, number>> | undefined): SdkRead {
  const jobs = sdkJobs(lines);
  const derived: Record<string, number> = {};
  for (const name of SDK_CLAIM_CASES) {
    const values = jobs.flatMap((job) => caseRatios(job.candidate).filter((item) => item.case === name).map((item) => Math.log(item.ratio)));
    if (values.length >= MIN_TRACE_JOBS) derived[name] = Math.exp(runLimit(values, { digits: 4 }).limit);
  }
  if (margins === undefined) return { derived, gate: undefined };
  // A case with no margin cannot come: `sdkMargins` needs each case. The value NaN stops the verdict with an error.
  const gate = notSlowerVerdict(jobs, { margin: (name) => margins[name] ?? Number.NaN, looks: [TRACE_SDK_ROUNDS] });
  return { derived, gate };
}

/** The claim of the worker of checkpoints: its signals with no SDK take less than 1 % of a round. */
export const CHECKPOINT_CLAIM = 0.01;

/** The samples of each of the two times in a child of `checkpoint-cost-child.ts`. */
export const CHECKPOINT_SAMPLES = 40;

/** One line of the records of a job: the median time of a round, and the median time of the signals of a request. */
export interface CheckpointRecordLine {
  readonly record: "checkpoint";
  readonly job: string;
  readonly roundMs: number;
  readonly signalMs: number;
}

/** The share of the signals in a round. */
export interface CheckpointRead {
  /** The share of each job, in the order of the records. */
  readonly shares: readonly { readonly job: string; readonly share: number }[];
  /** The case of the gate record: the share of the worst job against `CHECKPOINT_CLAIM`. */
  readonly gate: GateRecordCase;
}

/** This function tells if a parsed line is a record of the worker of checkpoints. */
function isCheckpointLine(line: unknown): line is CheckpointRecordLine {
  if (typeof line !== "object" || line === null) return false;
  const record = line as Readonly<Record<string, unknown>>;
  return record["record"] === "checkpoint" && typeof record["job"] === "string";
}

/**
 * This function gives the share of the signals in a round for each job, and the verdict of the worst job. It gives
 * `undefined` when no line is a record of the worker of checkpoints, or when one of `jobs` has no such record.
 *
 * @param jobs - The names of the jobs that measured the trace. Each of them also measures the worker of checkpoints.
 * @throws RangeError for a record with a time that is not a number above 0. Such a time gives no share.
 */
export function checkpointRead(lines: readonly unknown[], jobs: readonly string[]): CheckpointRead | undefined {
  const shares = lines.filter(isCheckpointLine).map(({ job, roundMs, signalMs }) => {
    if (![roundMs, signalMs].every((ms) => Number.isFinite(ms) && ms > 0)) throw new RangeError(`The job ${job} gave the times ${roundMs} and ${signalMs}. Each time is a number above 0.`);
    return { job, share: signalMs / roundMs };
  });
  if (shares.length === 0 || jobs.some((name) => !shares.some(({ job }) => job === name))) return undefined;
  const value = Math.max(...shares.map(({ share }) => share));
  return { shares, gate: { case: "round", outcome: value < CHECKPOINT_CLAIM ? "within" : "beyond", value, limit: CHECKPOINT_CLAIM, unit: "ratio" } };
}

/** This function gives the measured ratio of a case in each job that has rounds. */
function jobRatios(item: NotSlowerVerdict["cases"][number]): number[] {
  return item.jobs.flatMap((job) => (job.rounds > 0 && job.centre !== undefined ? [Math.exp(job.centre)] : []));
}

/**
 * This function gives the cases of the gate record of a verdict. The value is the ratio of the worst job, and the limit is
 * the margin as a ratio. A case with no measure has no value.
 */
export function verdictRecordCases(gate: NotSlowerVerdict): GateRecordCase[] {
  return gate.cases.map((item) => {
    const ratios = jobRatios(item);
    return { case: item.case, outcome: item.outcome, ...(ratios.length === 0 ? {} : { value: Math.max(...ratios) }), limit: Math.exp(item.margin), unit: "ratio" };
  });
}

/**
 * This function gives the error line of a verdict, or `undefined` for a verdict that passes. The line has the outcome of
 * each case, and its reason has the measured ratios and the limit of each case that did not pass.
 *
 * @param title - The name of the read in the line.
 * @param ratio - The name of the ratio, for example `trace / no trace`.
 */
export function verdictLine(gate: NotSlowerVerdict, title: string, ratio: string): GateLine | undefined {
  const failed = gate.cases.filter((item) => item.outcome !== "within");
  const texts = failed.map((item) => {
    const ratios = jobRatios(item);
    const limit = `limit ${Math.exp(item.margin).toFixed(4)}`;
    if (ratios.length === 0) return `${item.case} has no measure, ${limit}`;
    const [low, high] = [Math.min(...ratios).toFixed(4), Math.max(...ratios).toFixed(4)];
    return `${item.case} measured ${low === high ? low : `${low} to ${high}`} over ${ratios.length} ${ratios.length === 1 ? "job" : "jobs"}, ${limit}`;
  });
  return gateLine(
    gate.cases.map((item) => ({ case: item.case, outcome: item.outcome })),
    { title, enforced: true, reason: `the ratio ${ratio}: ${texts.join("; ")}` },
  );
}

/**
 * This function gives a sentence for each record of the plan that the lines do not have. The plan is `MIN_TRACE_JOBS` jobs,
 * and each job gives a pair and its A/A pair for each case. With `sdk`, each job also gives them for each step of `SDK_STEPS`.
 *
 * A verdict reads only the records that it gets. Thus a job that stopped, or a case that no child gave, is no pass.
 */
export function missingRecords(lines: readonly unknown[], sdk: boolean): string[] {
  const jobs = traceJobs(lines);
  const missing: string[] = [];
  if (jobs.length < MIN_TRACE_JOBS) missing.push(`The records have ${jobs.length} jobs of ${MIN_TRACE_JOBS}.`);
  const sdkLines = lines.filter(isSdkRecordLine);
  for (const { job, candidate, aa } of jobs) {
    for (const name of TRACE_CASES) {
      if (!candidate.some((time) => time.case === name) || !aa.some((time) => time.case === name)) missing.push(`The job ${job} has no pair of the case ${name}.`);
    }
    if (!sdk) continue;
    for (const { from, to, cases } of SDK_STEPS) {
      for (const name of cases) {
        const own = sdkLines.filter((line) => line.job === job && line.from === from && line.to === to && line.case === name);
        if (!own.some((line) => line.pair === "trace") || !own.some((line) => line.pair === "aa")) missing.push(`The job ${job} has no pair of the case ${name} for the step ${from} to ${to}.`);
      }
    }
  }
  return missing;
}
