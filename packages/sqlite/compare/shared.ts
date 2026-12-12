/**
 * The store comparison and its children share these parts: the arms, the events, the
 * measures and the format of a record.
 *
 * The question: which store keeps a busy log of record changes on Windows? The arms are the three candidates.
 * - `git`: each change is a commit and a push, with the same 8 git commands as a commit queue that pushes each write.
 * - `sqlite`: each change is one append to an event log of this package, with `synchronous` FULL, the default.
 * - `sqlite-normal`: the same log with `synchronous` NORMAL. A power cut can lose its last commits. A process stop cannot.
 * - `mongo`: each change is one insert in a Mongo 7 replica set of one member, with the write concern `majority` and `j`.
 */
import { quantile } from "@mark1russell7/rigor-statistics";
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

/** The format of a record of one arm at one rung. */
export const COMPARE_FORMAT = "sqlite-compare/1";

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
  /** The time from the first write to the last acknowledgement, in ms. */
  readonly wallMs: number;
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

/** The record of one arm at one rung. */
export interface CompareRecord {
  readonly format: typeof COMPARE_FORMAT;
  readonly arm: Arm;
  readonly events: number;
  readonly records: number;
  readonly runner: string;
  readonly platform: string;
  readonly cpu: string;
  readonly node: string;
  /** The version of the store: git, SQLite or Mongo. */
  readonly store: string;
  readonly buildMs: number;
  /** One writer, one write after the other. */
  readonly sequential: Latency & {
    readonly startsPerWrite: number;
    readonly writerRss: number;
    readonly serverRss: number | null;
  };
  /** Several writers at the same time. */
  readonly concurrent: {
    readonly writers: number;
    readonly writes: number;
    readonly errors: number;
    readonly error: string;
    readonly wallMs: number;
    readonly perSecond: number;
    readonly latency: Latency;
  };
  /** The history of one record: each of its events in order. */
  readonly history: {
    readonly queries: number;
    readonly p50: number;
    readonly max: number;
    readonly eventsPerRecord: number;
  };
  /** The copy of the whole store, and its restore into a new place with a check. */
  readonly backup: {
    readonly ms: number;
    readonly bytes: number;
    readonly restoreMs: number;
    readonly restoredEvents: number;
  };
  /** A stop of the store process with no warning, during a run of writes. */
  readonly crash: {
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
    /** The time from the stop to the first good write, in ms. */
    readonly recoveryMs: number;
  };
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

/** This function gives the Markdown table of the records, one row for each arm and rung. */
export function compareTable(records: readonly CompareRecord[]): string {
  const head = [
    "Arm",
    "Events",
    "Build",
    "Write p50",
    "Write p95",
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
  const rows = records.map((r) => [
    r.arm,
    r.events.toLocaleString("en-US"),
    cell(r.buildMs / 1000, " s"),
    cell(r.sequential.p50, " ms"),
    cell(r.sequential.p95, " ms"),
    String(r.sequential.startsPerWrite),
    mb(r.sequential.writerRss),
    mb(r.sequential.serverRss),
    String(r.concurrent.writers),
    cell(r.concurrent.perSecond),
    `${String(r.concurrent.errors)} of ${String(r.concurrent.writes)}`,
    cell(r.history.p50, " ms"),
    cell(r.backup.ms / 1000, " s"),
    mb(r.backup.bytes),
    cell(r.backup.restoreMs / 1000, " s"),
    `${String(r.crash.lost)} of ${String(r.crash.acknowledged)} (${r.crash.stopped})`,
    r.crash.staleLocks.length === 0 ? "none" : r.crash.staleLocks.join(", "),
    r.crash.writeAfter ? `yes, ${cell(r.crash.recoveryMs / 1000, " s")}` : `no: ${r.crash.writeAfterError.slice(0, 80)}`,
  ]);
  const line = (cells: readonly string[]): string => `| ${cells.map((each) => each.replaceAll("|", "/")).join(" | ")} |`;
  return [line(head), line(head.map(() => "---")), ...rows.map(line)].join("\n");
}
