/**
 * One writer of the store comparison. The driver `run.ts` starts it:
 * `node compare/writer.ts --arm <arm> --dir <folder> --events <n> --writer <k> --writes <m> --run <tag> [--mongo-uri <uri>]`.
 *
 * The writer writes `m` events, one after the other. With `--writes 0`, it writes until a stop. After each
 * acknowledgement, it writes the line `ack <id>` to its standard output at once. Thus the driver knows each acknowledged
 * write when it stops the writer or the server. At its end, the writer writes one JSON line with its result.
 *
 * With `--barrier`, the writer opens its store, writes the line `ready` and waits for the end of its standard input.
 */
import { readSync, writeSync } from "node:fs";
import { parseArgs } from "node:util";
import { type Arm, isArm, writeEvent, type WriterResult } from "./shared.ts";
import { openWriter } from "./stores.ts";

const { values } = parseArgs({
  options: {
    arm: { type: "string" },
    dir: { type: "string" },
    events: { type: "string" },
    writer: { type: "string", default: "0" },
    writes: { type: "string", default: "1" },
    run: { type: "string", default: "w" },
    "mongo-uri": { type: "string" },
    "stop-on-error": { type: "boolean", default: false },
    barrier: { type: "boolean", default: false },
  },
});
const arm = values.arm ?? "";
const events = Number(values.events);
const writer = Number(values.writer);
const writes = Number(values.writes);
if (!isArm(arm) || values.dir === undefined || !Number.isSafeInteger(events) || !Number.isSafeInteger(writer) || !Number.isSafeInteger(writes) || writes < 0) {
  throw new RangeError(`The writer needs --arm, --dir, --events, --writer and --writes, not ${JSON.stringify(values)}.`);
}

/** This function writes one line to the standard output at once, so a stop after it does not lose it. */
function line(text: string): void {
  writeSync(1, `${text}\n`);
}

const store = openWriter({
  arm: arm as Arm,
  dir: values.dir,
  events,
  mongoUri: values["mongo-uri"],
});
const ms: number[] = [];
let errors = 0;
let error = "";
if (values.barrier) {
  line("ready");
  // The parent ends the input of each writer at the same time
  while (readSync(0, Buffer.alloc(16)) > 0);
}
const now = (): number => performance.timeOrigin + performance.now();
const startedAt = now();
let endedAt = startedAt;
for (let w = 0; writes === 0 || w < writes; w++) {
  const event = writeEvent(values.run, writer, w, events);
  const t = performance.now();
  try {
    await store.write(event);
    ms.push(performance.now() - t);
    endedAt = now();
    line(`ack ${event.id}`);
  } catch (caught) {
    errors += 1;
    if (error === "") error = caught instanceof Error ? caught.message : String(caught);
    if (values["stop-on-error"]) break;
  }
}
await store.close();
const result: WriterResult = {
  kind: "result",
  writer,
  writes: ms.length + errors,
  errors,
  error,
  ms,
  starts: store.starts(),
  rss: process.memoryUsage().rss,
  startedAt,
  endedAt,
};
line(JSON.stringify(result));
