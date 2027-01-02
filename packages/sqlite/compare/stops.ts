/**
 * The ends of the store comparison: the test for a child that ended, and the end of a run. At the end of a run each server
 * stops and the folders go away, also after an error.
 */
import type { ChildProcess } from "node:child_process";
import { errorMessage } from "@mark1russell7/text";

/** This function tells if a child ended: with a code, or with a signal. A signal gives no code. */
export function ended(child: Pick<ChildProcess, "exitCode" | "signalCode">): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/**
 * This function does `work`, then each stop that `work` put into its list, then `clean`. An error of one step does not stop
 * the next step. With one error, the function throws it. With more, it throws an `AggregateError` with the first as its cause.
 */
export async function withStops<T>(work: (stops: (() => Promise<void>)[]) => Promise<T>, clean: () => void): Promise<T> {
  const stops: (() => Promise<void>)[] = [];
  const errors: unknown[] = [];
  let result: { readonly value: T } | undefined;
  try {
    result = { value: await work(stops) };
  } catch (error) {
    errors.push(error);
  }
  for (const end of await Promise.allSettled(stops.map(async (stop) => await stop()))) {
    if (end.status === "rejected") errors.push(end.reason);
  }
  try {
    clean();
  } catch (error) {
    errors.push(error);
  }
  if (errors.length > 1) throw new AggregateError(errors, `The run has ${String(errors.length)} errors. The first one: ${errorMessage(errors[0])}`, { cause: errors[0] });
  if (result === undefined || errors.length === 1) throw errors[0];
  return result.value;
}
