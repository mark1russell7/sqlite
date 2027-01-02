/**
 * The text of the filter of the experimental warning, for a script of a worker or of a child process. Such a script has
 * its own `process`, so it cannot use `quietSqliteWarning` of the caller.
 *
 * @packageDocumentation
 */
import { SQLITE_WARNING } from "./warning.ts";

/**
 * This text is the filter as JavaScript. It is a copy of `isSqliteWarning`, and a test compares the two. A script has it
 * before the load of `node:sqlite`.
 */
export const WARNING_FILTER: string = `const emitWarning = process.emitWarning;
process.emitWarning = function (warning, ...rest) {
  const first = rest[0];
  const kind = typeof first === "string" ? first : typeof first === "object" && first !== null && "type" in first ? first.type : warning instanceof Error ? warning.name : undefined;
  const text = typeof warning === "string" ? warning : warning.message;
  if (kind === "ExperimentalWarning" && String(text).startsWith(${JSON.stringify(SQLITE_WARNING)})) return;
  emitWarning.call(process, warning, ...rest);
};`;
