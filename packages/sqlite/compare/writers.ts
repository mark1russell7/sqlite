/**
 * The start of a writer child of the store comparison. The driver uses it for the stops with no warning, and the child
 * `arm.ts` uses it for the case `concurrent`.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { WriterResult } from "./shared.ts";
import type { Place } from "./stores.ts";

const WRITER = fileURLToPath(new URL("./writer.ts", import.meta.url));

/** A writer child that runs. */
export interface Running {
  readonly child: ChildProcess;
  /** The ids of the acknowledged writes, in order. */
  readonly acks: readonly string[];
  /** The result line, or undefined when the child stopped before its end. */
  readonly done: Promise<WriterResult | undefined>;
  /** The writer has its store open and waits. It rejects when a writer with a barrier stops before that. */
  readonly ready: Promise<void>;
  /** This function starts the writes of a writer with a barrier. */
  go(): void;
}

/** The parts of a writer: its number, the count of its writes and the tag of its run. */
export interface WriterPlan {
  readonly writer: number;
  /** The count of writes. With 0, the writer writes until a stop. */
  readonly writes: number;
  readonly run: string;
  /** With `true`, the writer stops at its first error. */
  readonly stopOnError?: boolean;
  /** With `true`, the writer opens its store and then waits for `go`. */
  readonly barrier?: boolean;
}

/** This function starts one writer child. */
export function startWriter(place: Place, plan: WriterPlan): Running {
  // The writer gets the flags of this process. Node.js 22.13 strips the types of TypeScript only with a flag, and a parent
  // that does not strip them, for example vitest, does not have the flag.
  const strip = process.features.typescript === false ? ["--experimental-strip-types"] : [];
  const args = [...process.execArgv, ...strip, WRITER, "--arm", place.arm, "--dir", place.dir, "--events", String(place.events)];
  args.push("--writer", String(plan.writer), "--writes", String(plan.writes), "--run", plan.run);
  if (place.mongoUri !== undefined) args.push("--mongo-uri", place.mongoUri);
  if (plan.stopOnError === true) args.push("--stop-on-error");
  if (plan.barrier === true) args.push("--barrier");
  const child = spawn(process.execPath, args, {
    stdio: [plan.barrier === true ? "pipe" : "ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const acks: string[] = [];
  let rest = "";
  let result: WriterResult | undefined;
  let errors = "";
  const { promise: ready, resolve: isReady, reject: notReady } = Promise.withResolvers<void>();
  // Only a caller with a barrier waits for it
  ready.catch(() => undefined);
  child.stdout?.setEncoding("utf8").on("data", (text: string) => {
    rest += text;
    const lines = rest.split("\n");
    rest = lines.pop() ?? "";
    for (const each of lines) {
      if (each.startsWith("ack ")) acks.push(each.slice(4).trim());
      else if (each === "ready") isReady();
      else if (each.startsWith("{")) result = JSON.parse(each) as WriterResult;
    }
  });
  child.stderr?.setEncoding("utf8").on("data", (text: string) => {
    errors += text;
  });
  const done = new Promise<WriterResult | undefined>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      notReady(new Error(`The writer ${String(plan.writer)} of ${place.arm} stopped before its first write: ${errors.slice(-800)}`));
      if (result === undefined && signal === null && code !== 0)
        reject(new Error(`The writer ${String(plan.writer)} of ${place.arm} stopped with the code ${String(code)}: ${errors.slice(-800)}`));
      else resolve(result);
    });
  });
  return { child, acks, done, ready, go: () => void child.stdin?.end() };
}
