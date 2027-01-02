/**
 * The stops with no warning of the store comparison. They examine a behaviour, not a time, so they are not a case of the
 * paired rounds. The driver does them after the rounds, because a stop can leave a store that a round does not expect.
 */
import { random } from "@mark1russell7/rigor-generators";
import { median } from "@mark1russell7/rigor-statistics";
import type { CrashFacts } from "./shared.ts";
import { armOps, type MongoServer, type Place } from "./stores.ts";
import { ended } from "./stops.ts";
import { type Running, startWriter } from "./writers.ts";

/** This function waits for a time. */
async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** This function waits until a writer has `n` acknowledged writes, or throws when the writer stops first. */
export async function untilAcks(running: Pick<Running, "acks"> & { readonly child: Pick<Running["child"], "exitCode" | "signalCode"> }, n: number, timeoutMs = 600_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (running.acks.length < n) {
    if (ended(running.child)) throw new Error(`The writer stopped after ${String(running.acks.length)} writes, before ${String(n)}.`);
    if (Date.now() > end) throw new Error(`The writer made ${String(running.acks.length)} writes in ${String(timeoutMs)} ms, not ${String(n)}.`);
    await sleep(5);
  }
}

/** The server of a store that a stop ends. The arms `git` and `sqlite` have no server. */
export interface CrashServer {
  readonly current: () => MongoServer;
  /** This function starts the server again on the same folder and port. */
  readonly restart: () => Promise<void>;
}

/**
 * This function stops a store process `trials` times during a run of writes: the server when the store has one, and else
 * the writer. It counts the acknowledged writes that the store does not have, and tells if a new write works.
 */
export async function crashTrials(place: Place, trials: number, server?: CrashServer): Promise<CrashFacts> {
  const ops = armOps(place);
  const draw = random(`sqlite-compare-crash-${place.arm}-${String(place.events)}`);
  let acknowledged = 0;
  let lost = 0;
  const staleLocks = new Set<string>();
  let writeAfter = true;
  let writeAfterError = "";
  const recoveries: number[] = [];
  for (let trial = 0; trial < trials; trial++) {
    const running = startWriter(place, { writer: 100 + trial, writes: 0, run: `crash${String(trial)}`, stopOnError: true });
    await untilAcks(running, 5 + draw.below(10));
    await sleep(draw.below(200));
    if (server === undefined) running.child.kill("SIGKILL");
    else await server.current().kill();
    await running.done.catch(() => undefined);
    // A child of the writer (a git command) does not stop with the writer. Give it the time to end.
    if (server === undefined) await sleep(3000);
    const acks = [...running.acks];
    for (const lock of ops.staleLocks()) staleLocks.add(lock);
    // The recovery starts after the stop is complete: a new server for Mongo, a new writer for git and SQLite
    const start = performance.now();
    await server?.restart();
    const after = await startWriter(place, { writer: 200 + trial, writes: 1, run: `after${String(trial)}` }).done.catch((error: unknown) => {
      writeAfterError = String(error);
      return undefined;
    });
    if (after === undefined || after.errors > 0) {
      writeAfter = false;
      if (writeAfterError === "") writeAfterError = after?.error ?? "no result";
      // The manual step: remove the locks, then write again
      ops.clearLocks();
      const again = await startWriter(place, { writer: 300 + trial, writes: 1, run: `again${String(trial)}` }).done;
      if (again === undefined || again.errors > 0) throw new Error(`A write after the removal of the locks failed: ${again?.error ?? "no result"}`);
    } else {
      recoveries.push(performance.now() - start);
    }
    acknowledged += acks.length;
    lost += await ops.missing(acks);
  }
  return {
    stopped: server === undefined ? "writer" : "server",
    acknowledged,
    lost,
    staleLocks: [...staleLocks],
    writeAfter,
    writeAfterError,
    recoveryMs: recoveries.length === 0 ? null : median(recoveries),
  };
}
