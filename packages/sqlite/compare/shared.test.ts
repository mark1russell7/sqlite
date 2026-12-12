import { describe, expect, it } from "vitest";
import {
  buildEvent,
  type CompareRecord,
  compareTable,
  EVENTS_PER_RECORD,
  latencyOf,
  parseChangeEvent,
  RECORDS_PER_FOLDER,
  recordKey,
  recordPath,
  recordsOf,
  writeEvent,
} from "./shared.ts";

describe("the events of the store comparison", () => {
  it("gives each record the same count of events in a build", () => {
    const events = 1000;
    const perKey = new Map<string, number>();
    for (let n = 0; n < events; n++) {
      const key = buildEvent(n, events).key;
      perKey.set(key, (perKey.get(key) ?? 0) + 1);
    }
    expect(perKey.size).toBe(recordsOf(events));
    expect(new Set(perKey.values())).toEqual(new Set([EVENTS_PER_RECORD]));
  });

  it("gives events of approximately 1 KiB with unique ids", () => {
    const a = writeEvent("seq", 0, 1, 10_000);
    const b = writeEvent("seq", 1, 1, 10_000);
    expect(a.id).not.toBe(b.id);
    expect(JSON.stringify(a).length).toBeGreaterThan(900);
    expect(JSON.stringify(a).length).toBeLessThan(1200);
    expect(writeEvent("seq", 0, 1, 10_000)).toEqual(a);
    expect(parseChangeEvent(JSON.parse(JSON.stringify(a)))).toEqual(a);
    expect(() => parseChangeEvent({ id: 1 })).toThrow(TypeError);
  });

  it("puts at most RECORDS_PER_FOLDER records in one folder of the git arm", () => {
    expect(recordPath(recordKey(0))).toBe("db/f0000/rec-0000000.json");
    expect(recordPath(recordKey(RECORDS_PER_FOLDER - 1))).toBe("db/f0000/rec-0000999.json");
    expect(recordPath(recordKey(RECORDS_PER_FOLDER))).toBe("db/f0001/rec-0001000.json");
  });

  it("gives the latency facts of a list of times", () => {
    expect(latencyOf([])).toEqual({ count: 0, p50: Number.NaN, p95: Number.NaN, max: Number.NaN });
    const facts = latencyOf(Array.from({ length: 101 }, (_, k) => k));
    expect(facts).toEqual({ count: 101, p50: 50, p95: 95, max: 100 });
  });
});

describe("the table of the records", () => {
  it("gives one row for each record, with the lost writes and the locks", () => {
    const latency = { count: 1, p50: 1, p95: 2, max: 3 };
    const record: CompareRecord = {
      format: "sqlite-compare/1",
      arm: "git",
      events: 10_000,
      records: 1000,
      runner: "r",
      platform: "win32 x64",
      cpu: "cpu",
      node: "v24",
      store: "git",
      buildMs: 1500,
      sequential: { ...latency, startsPerWrite: 8, writerRss: 50 * 2 ** 20, serverRss: null },
      concurrent: { writers: 4, writes: 200, errors: 1, error: "x", wallMs: 1000, perSecond: 199, latency },
      history: { queries: 20, p50: 12.345, max: 20, eventsPerRecord: 10 },
      backup: { ms: 0, bytes: 2 ** 20, restoreMs: 2500, restoredEvents: 10_000 },
      crash: { stopped: "writer", acknowledged: 50, lost: 0, staleLocks: ["work/.git/index.lock"], writeAfter: false, writeAfterError: "a | b", recoveryMs: Number.NaN },
    };
    const lines = compareTable([record]).split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[2]).toContain("| git | 10,000 | 1.50 s | 1.00 ms | 2.00 ms | 8 | 50.0 MB | - | 4 | 199 | 1 of 200 | 12.3 ms |");
    expect(lines[2]).toContain("0 of 50 (writer) | work/.git/index.lock | no: a / b |");
  });
});
