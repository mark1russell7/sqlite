/**
 * The store comparison and its children share these parts: the arms, the events, the
 * cases, the ratios and the format of a record.
 *
 * The question: which store keeps a busy log of record changes on Windows? The arms are the three candidates.
 * - `git`: each change is a commit and a push, with the 8 git commands of a commit queue that pushes each write.
 *   The setting `core.fsync` is `all`, so a power cut loses no commit. The default of git does not sync the references.
 * - `sqlite`: each change is one append to an event log of this package, with `synchronous` FULL, the default.
 * - `sqlite-normal`: the same log with `synchronous` NORMAL. A power cut can lose its last commits. A process stop cannot.
 * - `mongo`: each change is one insert in a Mongo 7 replica set of one member, with the write concern `majority` and `j`.
 */
import { balancedRounds, type CaseInterval, caseIntervals } from "@mark1russell7/rigor-bench";
import type { FreshRecord, FreshRun } from "@mark1russell7/rigor-bench/fresh";
import { median, quantile } from "@mark1russell7/rigor-statistics";
import type { LogRecord } from "../src/index.ts";

/** The arms of the comparison. */
export const ARMS = ["git", "sqlite", "sqlite-normal", "mongo"] as const;

/** The name of one arm. */
export type Arm = (typeof ARMS)[number];

/** This function tells if a text is the name of an arm. */
export function isArm(text: string): text is Arm {
  return (ARMS as readonly string[]).includes(text);
}

/** The count of events of each record. A log of `n` events has `n / EVENTS_PER_RECORD` records. */
export const EVENTS_PER_RECORD = 10;

/** The count of records in one folder of the `git` arm. A folder of a busy repository has up to some thousand files. */
export const RECORDS_PER_FOLDER = 1000;

/** The count of characters of the summary of each event. With its other fields, one event takes approximately 1 KiB. */
export const PAD_CHARS = 800;

/** The format of a record of one rung. */
export const COMPARE_FORMAT = "sqlite-compare/2";

/** The timed cases. Each child of the bench times one case of one arm. */
export const CASES = ["write", "concurrent", "history", "backup"] as const;

/** The name of one timed case. */
export type Case = (typeof CASES)[number];

/** The text of each case, with the meaning of its time. */
export const CASE_TEXT: Readonly<Record<Case, string>> = {
  write: "one write, the median of one writer",
  concurrent: "one write of several writers at the same time, the wall time over the count",
  history: "the history of one record, the median",
  backup: "a copy of the store and its restore with a check (each push of git is its copy)",
};

/** This function tells if a text is the name of a timed case. */
export function isCase(text: string): text is Case {
  return (CASES as readonly string[]).includes(text);
}

/** The fewest rounds that give an interval of a median at the level 0.95. */
export const MIN_ROUNDS = 6;

/** This function gives the arm that each other arm is compared with: `sqlite`, or the first arm of a run with no `sqlite`. */
export function baseOf(arms: readonly Arm[]): Arm {
  const base = arms.includes("sqlite") ? "sqlite" : arms[0];
  if (base === undefined) throw new RangeError("The comparison needs 1 arm or more.");
  return base;
}

/**
 * This function gives the count of rounds of a run of `arms` arms and one A/A copy of the base. The count gives each arm
 * each position the same count of times, and it is `MIN_ROUNDS` or more.
 */
export function roundsOf(arms: number): number {
  const balanced = balancedRounds(arms + 1);
  return balanced * Math.ceil(MIN_ROUNDS / balanced);
}

/** This function gives the share of one round in a total count of operations. The share is `least` or more. */
export function perRound(total: number, rounds: number, least: number): number {
  return Math.max(least, Math.ceil(total / rounds));
}

/** One change of one record: the event of each arm. */
export interface ChangeEvent extends LogRecord {
  readonly id: string;
  readonly at: string;
  readonly type: string;
  /** The key of the record that the event changes. */
  readonly key: string;
  /** The position of the event in the build, or the number of the writer and its count for a later write. */
  readonly n: number;
  readonly status: string;
  readonly summary: string;
}

/** The statuses of the records. Each event sets one. */
const STATUSES = ["later", "active", "blocked", "done"] as const;

/** The start of the times of the events: one event each second from this time. */
const START_MS = Date.UTC(2026, 0, 1);

/** This function gives the key of the record with the number `k`. */
export function recordKey(k: number): string {
  return `rec-${String(k).padStart(7, "0")}`;
}

/** This function gives the count of records of a log of `events` events. */
export function recordsOf(events: number): number {
  return Math.max(1, Math.floor(events / EVENTS_PER_RECORD));
}

/** This function gives the folder of a record in the `git` arm: `db/f<k / RECORDS_PER_FOLDER>/<key>.json`. */
export function recordPath(key: string): string {
  const k = Number(key.slice("rec-".length));
  return `db/f${String(Math.floor(k / RECORDS_PER_FOLDER)).padStart(4, "0")}/${key}.json`;
}

/** This function makes one event. `id` is unique in the run, and `k` is the number of the record. */
export function changeEvent(id: string, n: number, k: number): ChangeEvent {
  const status = STATUSES[n % STATUSES.length] as string;
  const word = `${id} `;
  return {
    id,
    at: new Date(START_MS + n * 1000).toISOString(),
    type: "item.change",
    key: recordKey(k),
    n,
    status,
    summary: word.repeat(Math.ceil(PAD_CHARS / word.length)).slice(0, PAD_CHARS),
  };
}

/** This function gives event `n` of the build of a log of `events` events. Event `n` changes record `n mod records`. */
export function buildEvent(n: number, events: number): ChangeEvent {
  return changeEvent(`b-${String(n)}`, n, n % recordsOf(events));
}

/** This function gives write `w` of the writer `writer` of a run on a log of `events` events. The writes go to records in turn. */
export function writeEvent(run: string, writer: number, w: number, events: number): ChangeEvent {
  const records = recordsOf(events);
  return changeEvent(`${run}-${String(writer)}-${String(w)}`, events + w, (writer * 7919 + w * 104_729) % records);
}

/** This function throws when a stored value is not an event of the comparison. */
export function parseChangeEvent(value: unknown): ChangeEvent {
  const event = value as Partial<ChangeEvent> | null;
  if (typeof event !== "object" || event === null || typeof event.id !== "string" || typeof event.key !== "string" || typeof event.n !== "number") {
    throw new TypeError(`The value is not an event of the comparison: ${JSON.stringify(value).slice(0, 200)}`);
  }
  return event as ChangeEvent;
}

/** The result of one writer child. It prints it as the last line of its output. */
export interface WriterResult {
  readonly kind: "result";
  readonly writer: number;
  readonly writes: number;
  readonly errors: number;
  /** The first error text, or the empty text. */
  readonly error: string;
  /** The time of each write in ms, from its start to its acknowledgement. */
  readonly ms: readonly number[];
  /** The count of processes that the writer started for its writes. */
  readonly starts: number;
  /** The resident memory of the writer at its end, in bytes. */
  readonly rss: number;
  /** The time of the start of the first write, in ms of the clock of the computer. */
  readonly startedAt: number;
  /** The time of the last acknowledgement, in ms of the clock of the computer. */
  readonly endedAt: number;
}

/**
 * This function gives the time of a run of writers in ms: from the first write of the first writer to the last
 * acknowledgement of the last writer. The time of one writer is shorter when the writers do not overlap fully.
 */
export function wallOf(results: readonly Pick<WriterResult, "startedAt" | "endedAt">[]): number {
  return Math.max(...results.map((each) => each.endedAt)) - Math.min(...results.map((each) => each.startedAt));
}

/** The facts of the latencies of a list of writes. */
export interface Latency {
  readonly count: number;
  readonly p50: number;
  readonly p95: number;
  readonly max: number;
}

/** This function gives the median, the 95th percentile and the largest value of a list of times. */
export function latencyOf(ms: readonly number[]): Latency {
  if (ms.length === 0) return { count: 0, p50: Number.NaN, p95: Number.NaN, max: Number.NaN };
  return {
    count: ms.length,
    p50: quantile(ms, 0.5),
    p95: quantile(ms, 0.95),
    max: Math.max(...ms),
  };
}

/** The fields of the child line of the case `write`. */
export interface WriteFacts {
  /** The time of each write in ms. */
  readonly samples: readonly number[];
  readonly errors: number;
  readonly error: string;
  /** The count of processes that the writer started. */
  readonly starts: number;
  /** The resident memory of the writer at its end, in bytes. */
  readonly rss: number;
}

/** The fields of the child line of the case `concurrent`. */
export interface ConcurrentFacts {
  readonly samples: readonly number[];
  readonly writers: number;
  readonly writes: number;
  readonly errors: number;
  readonly error: string;
}

/** The fields of the child line of the case `history`. */
export interface HistoryFacts {
  readonly samples: readonly number[];
  readonly eventsPerRecord: number;
}

/** The copy of the whole store, and its restore into a new place with a check. */
export interface BackupFacts {
  readonly backupMs: number;
  readonly bytes: number;
  readonly restoreMs: number;
  readonly restoredEvents: number;
}

/** The fields of the child line of each case. */
export interface CaseFacts {
  readonly write: WriteFacts;
  readonly concurrent: ConcurrentFacts;
  readonly history: HistoryFacts;
  readonly backup: BackupFacts;
}

/** The result of the stops of a store process with no warning, during a run of writes. */
export interface CrashFacts {
  /** The process that the stop ends: the writer, or the server of the store. */
  readonly stopped: "writer" | "server";
  readonly acknowledged: number;
  /** The acknowledged writes that the store does not have after the stop. */
  readonly lost: number;
  /** The lock files that stay after the stop. */
  readonly staleLocks: readonly string[];
  /** True when a new write works after the stop with no manual step. */
  readonly writeAfter: boolean;
  readonly writeAfterError: string;
  /** The median time from the stop to the first good write in ms, or null when no write worked with no manual step. */
  readonly recoveryMs: number | null;
}

/** The facts of one arm at one rung that are not a timed case. */
export interface ArmFacts {
  readonly arm: Arm;
  /** The version of the store: git, SQLite or Mongo. */
  readonly store: string;
  readonly buildMs: number;
  readonly serverRss: number | null;
  readonly crash: CrashFacts;
}

/** The ratio of an arm to the base for one case: the time of the arm over the time of the base, with its interval. */
export interface ArmRatio extends CaseInterval {
  readonly arm: Arm;
  /** True for the A/A pair: two copies of the base. Its interval contains 1 when the runner has no bias. */
  readonly aa: boolean;
}

/** The record of one rung: the arms, the paired rounds and the ratios. */
export interface CompareRecord {
  readonly format: typeof COMPARE_FORMAT;
  readonly events: number;
  readonly records: number;
  readonly runner: string;
  readonly commit: string;
  readonly at: string;
  readonly platform: string;
  readonly cpu: string;
  readonly node: string;
  readonly rounds: number;
  readonly base: Arm;
  readonly arms: readonly ArmFacts[];
  readonly ratios: readonly ArmRatio[];
  readonly skipped: FreshRun["skipped"];
  /** The records of each pair, by the id of the pair, as the fresh runner gives them. */
  readonly pairs: FreshRun["pairs"];
}

/** This function gives the id of the A/A pair of a base. */
function aaOf(base: Arm): string {
  return `${base}~aa`;
}

/**
 * This function gives the ratio of each arm and of the A/A pair for each case, with the interval of its median over the
 * rounds. The interval comes from `medianInterval` of `@mark1russell7/rigor-statistics`, at the level 0.95.
 */
export function ratiosOf(pairs: FreshRun["pairs"], base: Arm, arms: readonly Arm[]): ArmRatio[] {
  const others = arms.filter((arm) => arm !== base).map((arm) => ({ arm, aa: false, id: arm as string }));
  return [...others, { arm: base, aa: true, id: aaOf(base) }].flatMap(({ arm, aa, id }) => caseIntervals(pairs[id] ?? []).map((each) => ({ arm, aa, ...each })));
}

/** The children of one arm on one case: the time of each child, and its fields. */
export interface Children<C extends Case> {
  readonly ms: readonly number[];
  readonly facts: readonly CaseFacts[C][];
}

/** This function gives the children of an arm on a case. The base has one child for each round, which all pairs share. */
export function childrenOf<C extends Case>(record: Pick<CompareRecord, "pairs" | "base">, arm: Arm, name: C): Children<C> {
  const side = arm === record.base ? "a" : "b";
  const rows: readonly FreshRecord[] = (record.pairs[arm === record.base ? aaOf(arm) : arm] ?? []).filter((row) => row.case === name);
  return { ms: rows.map((row) => row[side]), facts: rows.map((row) => row.fields?.[side].extra as unknown as CaseFacts[C]) };
}

/** This function gives a number for a table: a short form with at most 3 significant digits. */
export function cell(value: number, unit = ""): string {
  if (!Number.isFinite(value)) return "-";
  const text = value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2);
  return `${text}${unit}`;
}

/** This function gives a size in bytes as MB. */
export function mb(bytes: number | null): string {
  return bytes === null ? "-" : `${(bytes / 2 ** 20).toFixed(bytes >= 100 * 2 ** 20 ? 0 : 1)} MB`;
}

/** This function gives the median of a list, or `NaN` for an empty list. */
function mid(values: readonly number[]): number {
  return values.length === 0 ? Number.NaN : median(values);
}

/** This function gives the sum of a list. */
function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

/** This function gives the lines of a Markdown table. */
function markdown(rows: readonly (readonly string[])[]): string {
  const line = (cells: readonly string[]): string => `| ${cells.map((each) => each.replaceAll("|", "/")).join(" | ")} |`;
  const [head = [], ...rest] = rows;
  return [line(head), line(head.map(() => "---")), ...rest.map(line)].join("\n");
}

/** This function gives the Markdown table of the values of a rung, one row for each arm. */
export function valueTable(record: CompareRecord): string {
  const head = [
    "Arm",
    "Build",
    "Write p50",
    "Write p95",
    "Write errors",
    "Starts/write",
    "Writer RSS",
    "Server RSS",
    "Writers",
    "Concurrent writes/s",
    "Concurrent errors",
    "History p50",
    "Backup",
    "Backup size",
    "Restore",
    "Crash: lost of acked",
    "Stale locks",
    "Write after crash",
  ];
  const rows = record.arms.map(({ arm, buildMs, serverRss, crash }) => {
    const write = childrenOf(record, arm, "write");
    const concurrent = childrenOf(record, arm, "concurrent");
    const history = childrenOf(record, arm, "history");
    const backup = childrenOf(record, arm, "backup");
    const latency = latencyOf(write.facts.flatMap((each) => each.samples));
    const attempts = latency.count + sum(write.facts.map((each) => each.errors));
    const rss = mid(write.facts.map((each) => each.rss));
    const bytes = mid(backup.facts.map((each) => each.bytes));
    return [
      arm,
      cell(buildMs / 1000, " s"),
      cell(latency.p50, " ms"),
      cell(latency.p95, " ms"),
      `${String(attempts - latency.count)} of ${String(attempts)}`,
      latency.count === 0 ? "-" : String(Math.round((sum(write.facts.map((each) => each.starts)) / latency.count) * 10) / 10),
      mb(Number.isFinite(rss) ? rss : null),
      mb(serverRss),
      String(concurrent.facts[0]?.writers ?? "-"),
      cell(1000 / mid(concurrent.ms)),
      `${String(sum(concurrent.facts.map((each) => each.errors)))} of ${String(sum(concurrent.facts.map((each) => each.writes)))}`,
      cell(mid(history.ms), " ms"),
      cell(mid(backup.facts.map((each) => each.backupMs)) / 1000, " s"),
      mb(Number.isFinite(bytes) ? bytes : null),
      cell(mid(backup.facts.map((each) => each.restoreMs)) / 1000, " s"),
      `${String(crash.lost)} of ${String(crash.acknowledged)} (${crash.stopped})`,
      crash.staleLocks.length === 0 ? "none" : crash.staleLocks.join(", "),
      crash.writeAfter ? `yes, ${cell((crash.recoveryMs ?? Number.NaN) / 1000, " s")}` : `no: ${crash.writeAfterError.slice(0, 80)}`,
    ];
  });
  return markdown([head, ...rows]);
}

/** This function gives the Markdown table of the ratios of a rung: one row for each case, one column for each arm. */
export function ratioTable(record: CompareRecord): string {
  const columns = [...record.arms.map((each) => each.arm).filter((arm) => arm !== record.base), record.base];
  const head = ["Time of one operation", ...columns.map((arm) => (arm === record.base ? `${arm} / ${arm} (A/A)` : `${arm} / ${record.base}`))];
  const rows = CASES.map((name) => [
    CASE_TEXT[name],
    ...columns.map((arm) => {
      const found = record.ratios.find((each) => each.arm === arm && each.case === name);
      return found === undefined ? "-" : `${cell(found.ratio)} [${cell(found.low)}, ${cell(found.high)}]`;
    }),
  ]);
  return markdown([head, ...rows]);
}

/** This function gives the Markdown report of a rung: the runner, the values, the ratios and the skipped cases. */
export function compareReport(record: CompareRecord): string {
  return [
    `### The store comparison with ${record.events.toLocaleString("en-US")} events on ${record.runner}`,
    "",
    `${record.platform}, ${record.cpu}, Node.js ${record.node}. Each case has ${String(record.rounds)} rounds, with a fresh process for each arm.`,
    "",
    valueTable(record),
    "",
    "Each ratio is a median over the rounds, with its interval at the level 0.95.",
    "",
    ratioTable(record),
    ...record.skipped.map((skip) => `\nThe case ${skip.case} has no result: the arm ${skip.arm} gave the reason "${skip.reason}".`),
    "",
  ].join("\n");
}
