/**
 * A child of the trace-cost gate (`trace-cost.ts`): `node bench/checkpoint-cost-child.ts [--flip]`. It measures the
 * share of `checkpointTelemetry()` in one round of the worker of checkpoints, in a process with no SDK of OpenTelemetry.
 *
 * - The time of a round is the time from `round()` to its outcome, on a worker with no telemetry. The WAL file has no new
 *   page, so this is the cheapest round. Each other round is longer, and the share of the signals in it is smaller.
 * - The time of the signals is the time of one `request("round")` and its `end`, with the outcome of a real round. The
 *   code runs on the thread of the caller. Thus a direct time of the code has less noise than two times of a round.
 * - The samples of the two times come in turn, so a slow period of the runner falls on the two.
 *
 * With `--flip`, each request waits a tenth of a round. The flip shows one time that the gate blocks a cost.
 *
 * The last line on the standard output is `{ "roundMs": n, "signalMs": n, "samples": n }`, with the medians.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { median } from "@mark1russell7/rigor-statistics";
import { startCheckpointWorker, type CheckpointOutcome, type CheckpointTelemetry } from "../src/checkpoint-worker.ts";
import { setAutocheckpoint } from "../src/checkpoint.ts";
import { openDatabase } from "../src/database.ts";
import { checkpointTelemetry } from "../src/otel.ts";
import { CHECKPOINT_SAMPLES } from "./trace-cost-gate.ts";

/** The rounds of one sample, the requests of one sample, and the samples that warm the code. */
const ROUNDS = 20;
const REQUESTS = 2_000;
const WARM = 10;

const { values } = parseArgs({ options: { flip: { type: "boolean", default: false } } });
const folder = mkdtempSync(join(tmpdir(), "sqlite-checkpoint-cost-"));
const file = join(folder, "events.sqlite");
const db = openDatabase(file, { wal: true, synchronous: "NORMAL" });
setAutocheckpoint(db, 0);
db.exec("CREATE TABLE events (body TEXT); INSERT INTO events VALUES ('x')");

const worker = startCheckpointWorker({
  files: [file],
  // No round of the timer comes during the measure
  everyMs: 2 ** 31 - 1,
  onNote: (note) => {
    throw new Error(`The worker gave the note ${note.kind}.`);
  },
  onEnd: (error) => {
    throw error ?? new Error("The worker ended with no stop.");
  },
});
await worker.ready;

let outcomes: readonly CheckpointOutcome[] = [];

/** This function gives the time of one round in milliseconds, over a sample. */
async function roundSample(): Promise<number> {
  const start = performance.now();
  for (let round = 0; round < ROUNDS; round++) outcomes = await worker.round();
  return (performance.now() - start) / ROUNDS;
}

/** This function gives the time of the signals of one request in milliseconds, over a sample. */
function signalSample(telemetry: CheckpointTelemetry): number {
  const start = performance.now();
  for (let request = 0; request < REQUESTS; request++) telemetry.request("round").end(outcomes);
  return (performance.now() - start) / REQUESTS;
}

let flipMs = 0;
const own = checkpointTelemetry();
const flip: CheckpointTelemetry = {
  request(kind) {
    const start = performance.now();
    while (performance.now() - start < flipMs);
    return own.request(kind);
  },
};
const telemetry = values.flip ? flip : own;

for (let sample = 0; sample < WARM; sample++) {
  flipMs = (await roundSample()) / 10;
  signalSample(own);
}
if (outcomes.length !== 1 || outcomes[0]?.kind !== "copied") throw new Error(`A round gave ${JSON.stringify(outcomes)}, not one copied file.`);

const rounds: number[] = [];
const signals: number[] = [];
for (let sample = 0; sample < CHECKPOINT_SAMPLES; sample++) {
  rounds.push(await roundSample());
  signals.push(signalSample(telemetry));
}

await worker.stop();
db.close();
rmSync(folder, { recursive: true, force: true });
process.stdout.write(`${JSON.stringify({ roundMs: median(rounds), signalMs: median(signals), samples: CHECKPOINT_SAMPLES })}\n`);
