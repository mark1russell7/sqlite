// A model-based test of the prune and the redaction of a log. Random sequences of appends, prunes and redactions run on a
// log and on a plain model. After each step the test examines the invariants: the head does not go down, the log gives no
// position two times, a redacted event keeps its id and its position, and each prune leaves a record.
import { seedOf } from "@mark1russell7/rigor-generators";
import { runModel, step, type Step } from "@mark1russell7/rigor-testkit/model";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { LogRecord, Pruned, Redaction } from "./event-log.ts";
import { openEventLog, type EventLogFile } from "./event-log-file.ts";

interface Fact extends LogRecord {
  readonly value: number;
}

const parse = (value: unknown): Fact => value as Fact;
const time = (second: number): string => `2026-12-01T00:00:0${String(second)}Z`;
const TYPES = ["x", "y"] as const;

/** One row of the model: an event that the log keeps, with its position, and its redaction when it has one. */
interface Row {
  readonly seq: number;
  readonly event: Fact;
  redaction: Redaction | undefined;
}

/** The model of a log. */
interface Model {
  /** The highest position that the log gave. */
  head: number;
  /** Each position that the log gave. */
  readonly given: Set<number>;
  /** The rows of the log by id. */
  readonly rows: Map<string, Row>;
  /** The low-water time of each type, and the low-water time of each type together. */
  readonly low: Map<string, string>;
  lowAll: string | undefined;
  /** The count of prunes. */
  prunes: number;
  /** The facts of the last prune when it removed no event. */
  emptyPrune: { readonly key: string; readonly at: string } | undefined;
}

type Sut = EventLogFile<Fact>;

const later = (a: string | undefined, b: string | undefined): string | undefined => (a === undefined ? b : b === undefined ? a : a > b ? a : b);
const lowWaterOf = (model: Model, type: string): string | undefined => later(model.lowAll, model.low.get(type));
const bySeq = (model: Model): Row[] => [...model.rows.values()].sort((a, b) => a.seq - b.seq);

const appendStep = fc
  .record({ id: fc.constantFrom("a", "b", "c", "d", "e", "f"), at: fc.integer({ min: 1, max: 9 }).map(time), type: fc.constantFrom(...TYPES), value: fc.constantFrom(1, 2) })
  .map((event): Step<Sut, Model> =>
    step<Sut, Model>(`append ${JSON.stringify(event)}`, (sut, model) => {
      const result = sut.append(event);
      const row = model.rows.get(event.id);
      if (row !== undefined) {
        if (row.redaction !== undefined) expect(result).toEqual({ kind: "redacted", seq: row.seq });
        else if (JSON.stringify(row.event) === JSON.stringify(event)) expect(result).toEqual({ kind: "duplicate", seq: row.seq });
        else expect(result).toEqual({ kind: "conflict", seq: row.seq, stored: row.event });
        return;
      }
      const low = lowWaterOf(model, event.type);
      if (low !== undefined && low >= event.at) {
        expect(result).toEqual({ kind: "pruned", lowWater: low });
        return;
      }
      // The log gives the position after the head, and never a position that it gave before
      const seq = model.head + 1;
      expect(model.given.has(seq)).toBe(false);
      expect(result).toEqual({ kind: "added", seq });
      model.head = seq;
      model.given.add(seq);
      model.rows.set(event.id, { seq, event, redaction: undefined });
    }),
  );

const pruneStep = fc
  .record({
    through: fc.integer({ min: 1, max: 7 }).map(time),
    types: fc.option(fc.subarray([...TYPES], { minLength: 1 }), { nil: undefined }),
    limit: fc.option(fc.integer({ min: 1, max: 3 }), { nil: undefined }),
  })
  .map(({ through, types, limit }): Step<Sut, Model> =>
    step<Sut, Model>(`prune ${JSON.stringify({ through, types, limit })}`, (sut, model) => {
      const at = `P${String(model.prunes + 1)}`;
      const record = sut.prune({ through, types, limit, at });
      const inRange = (row: Row): boolean => row.event.at <= through && (types === undefined || types.includes(row.event.type as (typeof TYPES)[number]));
      const head = model.head;
      const removed = bySeq(model)
        .filter((row) => inRange(row) && row.seq < head)
        .slice(0, limit ?? Number.POSITIVE_INFINITY);
      for (const row of removed) model.rows.delete(row.event.id);
      const complete = ![...model.rows.values()].some(inRange);
      if (!complete) {
        for (const row of removed) model.low.set(row.event.type, later(model.low.get(row.event.type), row.event.at) ?? row.event.at);
      } else if (types === undefined) {
        model.lowAll = later(model.lowAll, through);
      } else {
        for (const type of types) model.low.set(type, later(model.low.get(type), through) ?? through);
      }
      // A prune that removes nothing and repeats the last prune gives the record of the last one
      const key = JSON.stringify([through, types, head, complete]);
      const isRepeat = removed.length === 0 && model.emptyPrune?.key === key;
      if (!isRepeat) model.prunes++;
      const isLimit = [...model.rows.values()].some((row) => inRange(row) && row.seq < head);
      const expected: Pruned = {
        n: model.prunes,
        at: isRepeat ? (model.emptyPrune as { at: string }).at : at,
        types,
        through,
        count: removed.length,
        first: removed[0]?.seq,
        last: removed.at(-1)?.seq,
        head,
        complete,
        stop: complete ? undefined : isLimit ? "limit" : "head",
      };
      expect(record).toEqual(expected);
      if (!isRepeat) model.emptyPrune = removed.length === 0 ? { key, at } : undefined;
    }),
  );

const redactStep = fc.record({ id: fc.constantFrom("a", "b", "c", "d", "e", "f", "missing"), reason: fc.constantFrom("erase", "request") }).map(
  ({ id, reason }): Step<Sut, Model> =>
    step<Sut, Model>(`redact ${id}`, (sut, model) => {
      const at = `R${String(model.head)}`;
      const redaction = sut.redact(id, { reason, at });
      const row = model.rows.get(id);
      if (row === undefined) {
        expect(redaction).toBeUndefined();
        return;
      }
      row.redaction ??= { seq: row.seq, id, type: row.event.type, at: row.event.at, reason, redactedAt: at };
      expect(redaction).toEqual(row.redaction);
    }),
);

function check(sut: Sut, model: Model): void {
  // The head does not go down: it is the highest position that the log gave
  expect(sut.head()).toBe(model.head);
  const rows = bySeq(model);
  const live = rows.filter((row) => row.redaction === undefined);
  expect([...sut.entries()]).toEqual(live.map((row) => ({ seq: row.seq, event: row.event })));
  expect(sut.count()).toBe(live.length);
  const counts = new Map<string, number>();
  for (const row of live) counts.set(row.event.type, (counts.get(row.event.type) ?? 0) + 1);
  expect(sut.counts()).toEqual(counts);
  // A redacted event keeps its id and its position, and a read does not give it
  expect(sut.redactions()).toEqual(rows.flatMap((row) => (row.redaction === undefined ? [] : [row.redaction])));
  for (const row of rows) if (row.redaction !== undefined) expect(sut.get(row.event.id)).toBeUndefined();
  // Each prune leaves a record
  expect(sut.prunes().map((record) => record.n)).toEqual(Array.from({ length: model.prunes }, (_, index) => index + 1));
  for (const type of TYPES) expect(sut.lowWater(type)).toBe(lowWaterOf(model, type));
}

describe("the prune and the redaction of a log, against a model", () => {
  it("keeps the head, gives no position two times, keeps each redacted id and position, and records each prune", async () => {
    await runModel<Sut, Model>({
      create: () => ({ sut: openEventLog(":memory:", parse), model: { head: 0, given: new Set(), rows: new Map(), low: new Map(), lowAll: undefined, prunes: 0, emptyPrune: undefined } }),
      steps: fc.oneof({ arbitrary: appendStep, weight: 5 }, { arbitrary: pruneStep, weight: 2 }, { arbitrary: redactStep, weight: 1 }),
      check,
      dispose: (sut) => sut.close(),
      maxSteps: 60,
      numRuns: 150,
      parameters: { seed: seedOf("event-log.prune-redact") },
    });
  });
});
