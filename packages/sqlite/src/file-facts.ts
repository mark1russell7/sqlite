/**
 * The shape of the telemetry of the work on one database file: a check, a quarantine, a salvage, a recovery or a
 * snapshot. This module has types and one small function, and it loads no other module.
 *
 * @packageDocumentation
 */

/** The work on one database file. */
export type FileOperation = "check" | "quarantine" | "recovery" | "salvage" | "snapshot";

/**
 * The end of the work on one database file, as one word of a small set.
 *
 * - `passed` and `broken`: the results of a check.
 * - `moved`: the files are in quarantine.
 * - `written`: the snapshot is at its path.
 * - `complete` and `lost`: a salvage or a recovery that kept each event, and one that lost an event or cannot tell.
 * - `orphan-journal`: the recovery of a path with a WAL, SHM or journal file and no database file.
 */
export type FileOutcomeKind = "passed" | "broken" | "moved" | "written" | "complete" | "lost" | "orphan-journal";

/** The facts of the end of the work on one database file. No fact holds a path, a name or a part of the data. */
export interface FileOutcome {
  /** This value is the end of the work. */
  readonly kind: FileOutcomeKind;
  /** These values are the counts and the sizes of the work, by the name of their attribute. */
  readonly facts: Readonly<Record<string, number | boolean>>;
  /** This text is the kind of the fault that the work found, for example `corrupt`. It is `undefined` for work that found none. */
  readonly problem?: string | undefined;
}

/**
 * The telemetry of the work on one database file. This module has no import of OpenTelemetry. The function
 * `fileTelemetry` of the entry `@mark1russell7/sqlite/otel` gives one with spans, a duration metric and a log record.
 */
export interface FileTelemetry {
  /** This function does the work and gives its result. `read` gives the outcome of the result. It throws the error of the work. */
  run<T>(operation: FileOperation, work: () => T, read: (result: T) => FileOutcome): T;
  /** This function is `run` for work with a promise. */
  runAsync<T>(operation: FileOperation, work: () => Promise<T>, read: (result: T) => FileOutcome): Promise<T>;
}

/** This function does the work with the telemetry, or only the work when there is no telemetry. */
export function observed<T>(telemetry: FileTelemetry | undefined, operation: FileOperation, work: () => T, read: (result: T) => FileOutcome): T {
  return telemetry === undefined ? work() : telemetry.run(operation, work, read);
}
