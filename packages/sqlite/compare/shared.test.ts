import { balancedRounds } from "@mark1russell7/rigor-bench";
import { type ChildLine, freshRun } from "@mark1russell7/rigor-bench/fresh";
import { describe, expect, it } from "vitest";
import {
  type Arm,
  ARMS,
  baseOf,
  buildEvent,
  type Case,
  CASES,
  childrenOf,
  type CompareRecord,
  compareReport,
  EVENTS_PER_RECORD,
  isCase,
  latencyOf,
  MIN_ROUNDS,
  parseChangeEvent,
  perRound,
  ratiosOf,
  ratioTable,
  RECORDS_PER_FOLDER,
  recordKey,
  recordPath,
  recordsOf,
  roundsOf,
  valueTable,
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

describe("the plan of the rounds", () => {
  it("compares with sqlite, or with the first arm of a run with no sqlite", () => {
    expect(baseOf(ARMS)).toBe("sqlite");
    expect(baseOf(["git", "mongo"])).toBe("git");
    expect(() => baseOf([])).toThrow(RangeError);
  });

  it("gives each count of arms a balanced count of rounds that is enough for an interval", () => {
    for (let arms = 1; arms <= ARMS.length; arms++) {
      const rounds = roundsOf(arms);
      expect(rounds).toBeGreaterThanOrEqual(MIN_ROUNDS);
      expect(rounds % balancedRounds(arms + 1)).toBe(0);
    }
    expect(roundsOf(ARMS.length)).toBe(10);
  });

  it("shares a total between the rounds, with a least count", () => {
    expect(perRound(200, 10, 5)).toBe(20);
    expect(perRound(201, 10, 5)).toBe(21);
    expect(perRound(20, 10, 5)).toBe(5);
  });

  it("knows the names of the cases", () => {
    expect(CASES.every(isCase)).toBe(true);
    expect(isCase("read")).toBe(false);
  });
});

/** The time of one operation of each arm in ms, for the false children. */
const TIMES: Readonly<Record<Arm, number>> = { git: 50, sqlite: 5, "sqlite-normal": 1, mongo: 10 };

/** The fields of the false child of each case. */
const FACTS: Readonly<Record<Case, (ms: number) => object>> = {
  write: (ms) => ({ samples: [ms, ms], errors: 1, error: "x", starts: 16, rss: 50 * 2 ** 20 }),
  concurrent: (ms) => ({ samples: [ms], writers: 4, writes: 20, errors: 1, error: "x" }),
  history: (ms) => ({ samples: [ms], eventsPerRecord: 10 }),
  backup: (ms) => ({ backupMs: ms * 0.25, bytes: 2 ** 20, restoreMs: ms * 0.75, restoredEvents: 1000 }),
};

/** This function makes the record of a run with false children. Each round is slower than the round before it, for all arms. */
async function recordWith(arms: readonly Arm[], line: (arm: Arm, name: Case, ms: number) => ChildLine): Promise<CompareRecord> {
  const base = baseOf(arms);
  const rounds = roundsOf(arms.length);
  const perChild = CASES.length * (arms.length + 1);
  let started = 0;
  const run = await freshRun({
    base: { id: base, command: [base] },
    candidates: arms.filter((arm) => arm !== base).map((arm) => ({ id: arm, command: [arm] })),
    cases: [...CASES],
    rounds,
    order: "arms",
    firstCase: 0,
    env: { cpu: "cpu", cores: 1, os: "os", arch: "x64", node: "v24" },
    start: async (argv) => {
      const drift = 1 + Math.floor(started++ / perChild);
      const arm = argv[0] as Arm;
      return { code: 0, stdout: JSON.stringify(line(arm, argv[2] as Case, TIMES[arm] * drift)), stderr: "" };
    },
  });
  const crash = { stopped: "writer", acknowledged: 50, lost: 0, staleLocks: ["work/.git/index.lock"], writeAfter: false, writeAfterError: "a | b", recoveryMs: null } as const;
  return {
    format: "sqlite-compare/2",
    events: 1000,
    records: 100,
    runner: "r",
    commit: "c",
    at: "2026-01-01T00:00:00.000Z",
    platform: "win32 x64",
    cpu: "cpu",
    node: "v24",
    rounds,
    base,
    arms: arms.map((arm) => ({ arm, store: arm, buildMs: 1500, serverRss: null, crash })),
    ratios: ratiosOf(run.pairs, base, arms),
    skipped: run.skipped,
    pairs: run.pairs,
  };
}

/** This function gives the line of a false child with its time and the facts of its case. */
function goodLine(_arm: Arm, name: Case, ms: number): ChildLine {
  return { ms, ...FACTS[name](ms) };
}

describe("the ratios and the report of a rung", () => {
  it("gives each arm its ratio to the base with an interval, and the A/A pair, for each case", async () => {
    const record = await recordWith(ARMS, goodLine);
    expect(record.ratios).toHaveLength(ARMS.length * CASES.length);
    for (const each of record.ratios) {
      const wanted = each.aa ? 1 : TIMES[each.arm] / TIMES.sqlite;
      // The rounds become slower, and the ratio of each round does not. A ratio of two medians over all children can move.
      for (const value of [each.ratio, each.low, each.high]) expect(value).toBeCloseTo(wanted, 9);
      expect(each.rounds).toBe(10);
      expect(each.coverage).toBeGreaterThanOrEqual(0.95);
      expect(each.aa).toBe(each.arm === "sqlite");
    }
  });

  it("gives an interval that holds the spread of the rounds", async () => {
    let k = 0;
    const record = await recordWith(["sqlite", "git"], (arm, name, ms) => goodLine(arm, name, arm === "git" ? ms * (1 + (k++ % 5) / 10) : ms));
    const ratio = record.ratios.find((each) => each.arm === "git" && each.case === "write");
    expect(ratio?.low).toBeLessThan(ratio?.ratio ?? 0);
    expect(ratio?.high).toBeGreaterThan(ratio?.ratio ?? 0);
  });

  it("gives the children of the base one time, and the children of each other arm", async () => {
    const record = await recordWith(["git", "sqlite"], goodLine);
    expect(childrenOf(record, "sqlite", "write").ms).toHaveLength(record.rounds);
    expect(childrenOf(record, "git", "write").ms).toHaveLength(record.rounds);
    expect(childrenOf(record, "git", "write").facts[0]).toEqual(FACTS.write(50));
    expect(childrenOf(record, "mongo", "write").ms).toEqual([]);
  });

  it("gives the tables with the values, the lost writes, the locks and the ratios", async () => {
    // Eight rounds with the times 1 to 8 times 50 ms: the median is 225 ms
    const record = await recordWith(["git"], goodLine);
    const values = valueTable(record).split("\n");
    expect(values).toHaveLength(3);
    expect(values[2]).toBe(
      "| git | 1.50 s | 225 ms | 400 ms | 8 of 24 | 8 | 50.0 MB | - | 4 | 4.44 | 8 of 160 | 225 ms | 0.06 s | 1.0 MB | 0.17 s | 0 of 50 (writer) | work/.git/index.lock | no: a / b |",
    );
    const both = ratioTable(await recordWith(["git", "sqlite"], goodLine)).split("\n");
    expect(both[0]).toBe("| Time of one operation | git / sqlite | sqlite / sqlite (A/A) |");
    expect(both).toHaveLength(2 + CASES.length);
    for (const row of both.slice(2)) expect(row).toContain("| 10.0 [10.0, 10.0] | 1.00 [1.00, 1.00] |");
  });

  it("names a case that an arm skipped, and gives no ratio for it", async () => {
    const record = await recordWith(["git", "sqlite"], (arm, name, ms) => (arm === "git" && name === "history" ? { skipped: "took too long" } : goodLine(arm, name, ms)));
    expect(record.ratios.some((each) => each.case === "history")).toBe(false);
    const report = compareReport(record);
    expect(report).toContain('The case history has no result: the arm git gave the reason "took too long".');
    expect(report).toContain("| the history of one record, the median | - | - |");
    expect(valueTable(record)).toContain("| - |");
  });
});
