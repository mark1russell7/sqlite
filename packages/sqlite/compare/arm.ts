/**
 * One child of the store comparison. The fresh runner of `@mark1russell7/rigor-bench` starts it for each arm, case and
 * round: `node compare/arm.ts --arm <arm> --dir <folder> --events <n> --writes <m> --writers <k> --writer-writes <m>
 * --history-queries <q> [--mongo-uri <uri>] --case <case>`.
 *
 * The child times one case on the store that the driver built. It prints one JSON line with the time of one operation in
 * ms and the facts of the case. The start of the process and the open of the store are not in the time of a write.
 */
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { random } from "@mark1russell7/rigor-generators";
import { median } from "@mark1russell7/rigor-statistics";
import { type Case, type CaseFacts, isArm, isCase, recordKey, recordsOf, writeEvent, wallOf } from "./shared.ts";
import { armOps, openWriter, type Place } from "./stores.ts";
import { startWriter } from "./writers.ts";

const { values } = parseArgs({
  options: {
    arm: { type: "string", default: "" },
    dir: { type: "string", default: "" },
    events: { type: "string" },
    writes: { type: "string" },
    writers: { type: "string" },
    "writer-writes": { type: "string" },
    "history-queries": { type: "string" },
    "mongo-uri": { type: "string" },
    case: { type: "string", default: "" },
  },
});

/** This function reads a whole number of 1 or more from an argument. */
function whole(name: "events" | "writes" | "writers" | "writer-writes" | "history-queries"): number {
  const value = Number(values[name]);
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`--${name} is a whole number of 1 or more, not ${String(values[name])}.`);
  return value;
}

const { arm, dir, case: name } = values;
if (!isArm(arm) || !isCase(name) || dir === "") throw new RangeError(`The child needs --arm, --dir and --case, not ${JSON.stringify(values)}.`);
const events = whole("events");
const place: Place = { arm, dir, events, mongoUri: values["mongo-uri"] };
// The children of all rounds write to one store, so the ids of each child are new.
const run = `r${randomUUID().slice(0, 13)}`;

/** The time of one operation of a case in ms, and the facts of the case. */
interface Timed<C extends Case> {
  readonly ms: number;
  readonly facts: CaseFacts[C];
}

const CASE_RUNS: { readonly [C in Case]: () => Promise<Timed<C>> } = {
  async write() {
    const writes = whole("writes");
    const store = openWriter(place);
    const samples: number[] = [];
    let errors = 0;
    let error = "";
    try {
      for (let w = 0; w < writes; w++) {
        const event = writeEvent(run, 0, w, events);
        const start = performance.now();
        try {
          await store.write(event);
          samples.push(performance.now() - start);
        } catch (caught) {
          errors += 1;
          if (error === "") error = caught instanceof Error ? caught.message : String(caught);
        }
      }
    } finally {
      await store.close();
    }
    if (samples.length === 0) throw new Error(`No write of ${arm} worked: ${error}`);
    return { ms: median(samples), facts: { samples, errors, error, starts: store.starts(), rss: process.memoryUsage().rss } };
  },

  async concurrent() {
    const writers = whole("writers");
    const writes = whole("writer-writes");
    const all = Array.from({ length: writers }, (_, k) => startWriter(place, { writer: k + 1, writes, run, barrier: true }));
    // Each writer has its store open before the first write of a writer
    await Promise.all(all.map((each) => each.ready));
    for (const each of all) each.go();
    const results = (await Promise.all(all.map((each) => each.done))).filter((each) => each !== undefined);
    const samples = results.flatMap((each) => each.ms);
    const error = results.find((each) => each.error !== "")?.error ?? "";
    if (samples.length === 0) throw new Error(`No write of the ${String(writers)} writers of ${arm} worked: ${error}`);
    return { ms: wallOf(results) / samples.length, facts: { samples, writers, writes: writers * writes, errors: writers * writes - samples.length, error } };
  },

  async history() {
    const ops = armOps(place);
    // Each arm reads the same records in each round
    const draw = random(`sqlite-compare-history-${String(events)}`);
    const samples: number[] = [];
    const counts: number[] = [];
    for (let q = 0; q < whole("history-queries"); q++) {
      const key = recordKey(draw.below(recordsOf(events)));
      const start = performance.now();
      counts.push(await ops.history(key));
      samples.push(performance.now() - start);
    }
    return { ms: median(samples), facts: { samples, eventsPerRecord: median(counts) } };
  },

  async backup() {
    const facts = await armOps(place).backup();
    if (facts.restoredEvents < events) throw new Error(`The restore of ${arm} has ${String(facts.restoredEvents)} events, not ${String(events)} or more.`);
    return { ms: facts.backupMs + facts.restoreMs, facts };
  },
};

const { ms, facts } = await CASE_RUNS[name]();
process.stdout.write(`${JSON.stringify({ ms, ...facts })}\n`);
