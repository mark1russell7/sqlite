import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { seedOf } from "@mark1russell7/rigor-generators";
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LogRecord } from "./event-log.ts";
import { openEventLog } from "./event-log-file.ts";
import { salvageEventLog, type Salvaged } from "./recovery.ts";

const PAGE = 4096;
const INTERIOR = 0x05;
const COUNT = 600;

interface Padded extends LogRecord {
  readonly pad: string;
}

const parse = (value: unknown): Padded => value as Padded;
/** An event of about 950 bytes, so a page has about 4 events. */
const padded = (n: number): Padded => ({ id: `e${String(n)}`, at: "2026-11-14T00:00:00Z", type: n % 3 === 0 ? "report" : "ack", pad: String(n).padStart(900, "x") });

let folder: string;
let file: string;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "sqlite-salvage-"));
  file = join(folder, "log.db");
});

afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

/** This function writes a closed log of `count` events, and applies a change to its tables before the close. */
function writeLog(path: string, count = COUNT, change?: string): void {
  const log = openEventLog(path, parse);
  log.appendAll(Array.from({ length: count }, (_, n) => padded(n + 1)));
  log.close();
  const db = new DatabaseSync(path);
  if (change !== undefined) db.exec(change);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
}

/** This function changes the bytes of the file. */
function edit(path: string, change: (bytes: Buffer) => void): void {
  const bytes = readFileSync(path);
  change(bytes);
  writeFileSync(path, bytes);
}

/** This function gives the root page of a table or an index, as an offset in the file. */
function rootOf(path: string, name: string): number {
  const db = new DatabaseSync(path, { readOnly: true });
  const { rootpage } = db.prepare("SELECT rootpage FROM sqlite_master WHERE name = ?").get(name) as { rootpage: number };
  db.close();
  return (rootpage - 1) * PAGE;
}

/** This function gives the offset of the page that has the body of an event in the table. */
function pageOf(bytes: Buffer, id: string): number {
  const at = bytes.indexOf(`{"id":"${id}"`);
  expect(at).toBeGreaterThan(PAGE);
  return Math.floor(at / PAGE) * PAGE;
}

/** This function gives the offset of the row number in the cell of an event, with its size in bytes. */
function rowNumberOf(bytes: Buffer, seq: number): { at: number; size: number } {
  const page = pageOf(bytes, `e${String(seq)}`);
  const varint = (at: number): { value: number; size: number } => {
    let value = 0;
    for (let size = 1; ; size++) {
      const byte = bytes.readUInt8(at + size - 1);
      value = value * 128 + (byte & 0x7f);
      if (byte < 0x80) return { value, size };
    }
  };
  for (let n = 0; n < bytes.readUInt16BE(page + 3); n++) {
    const cell = page + bytes.readUInt16BE(page + 8 + 2 * n);
    const at = cell + varint(cell).size;
    const { value, size } = varint(at);
    if (value === seq) return { at, size };
  }
  throw new Error(`The page has no row ${String(seq)}.`);
}

/**
 * This function gives the offsets of the keys from `low` to `high` in the root page of the table. The key of a cell comes
 * after the page number of its child. A key that is too low sends a seek to a wrong child.
 */
function interiorKeys(path: string, low: number, high: number): number[] {
  const root = rootOf(path, "events");
  const bytes = readFileSync(path);
  expect(bytes.readUInt8(root)).toBe(INTERIOR);
  return Array.from({ length: bytes.readUInt16BE(root + 3) }, (_, n) => root + bytes.readUInt16BE(root + 12 + 2 * n) + 4).filter((at) => {
    const key = (bytes.readUInt8(at) & 0x7f) * 128 + bytes.readUInt8(at + 1);
    return bytes.readUInt8(at) > 0x80 && key >= low && key <= high;
  });
}

/** This function salvages the file into a new log in memory, and gives the result with the ids of the new log. */
function salvage(path: string): { result: Salvaged; ids: Set<string> } {
  const target = openEventLog(":memory:", parse);
  const result = salvageEventLog(path, target, { parse });
  const ids = new Set(target.read().map(({ id }) => id));
  target.close();
  return { result, ids };
}

describe("the salvage of a broken table", () => {
  it("keeps the events below a wrong key of an interior page", () => {
    writeLog(file);
    const keys = interiorKeys(file, 480, 560);
    expect(keys.length).toBeGreaterThan(10);
    for (const at of keys) {
      const good = readFileSync(file);
      edit(file, (bytes) => bytes.writeUInt8(0x80, at));
      const { result, ids } = salvage(file);
      expect(ids.size).toBe(COUNT);
      expect(result).toMatchObject({ added: COUNT, lost: 0 });
      writeFileSync(file, good);
    }
  });

  it("counts each event that it does not keep when a page and a key are broken", () => {
    writeLog(file);
    edit(file, (bytes) => bytes.fill(0xff, pageOf(bytes, "e300"), pageOf(bytes, "e300") + PAGE));
    for (const at of interiorKeys(file, 480, 560)) {
      const good = readFileSync(file);
      edit(file, (bytes) => bytes.writeUInt8(0x80, at));
      const { result, ids } = salvage(file);
      expect(ids.size + result.lost).toBe(COUNT);
      expect(result.problems.length).toBeGreaterThan(0);
      writeFileSync(file, good);
    }
  });

  it.each([
    ["0", [0x80, 0x00]],
    ["16383", [0xff, 0x7f]],
  ])("keeps each event when the row number in a page is %s, and ends", (_, number) => {
    writeLog(file);
    edit(file, (bytes) => {
      const { at, size } = rowNumberOf(bytes, 500);
      expect(size).toBe(2);
      bytes.set(number, at);
    });
    const { result, ids } = salvage(file);
    expect(ids.size).toBe(COUNT);
    expect(result.problems.length).toBeGreaterThan(0);
  });

  it("tells the lost events of a page that SQLite reads with no fault", () => {
    writeLog(file);
    let inPage = 0;
    edit(file, (bytes) => {
      // A page with no cell is good for a read, but its events are gone
      const page = pageOf(bytes, "e300");
      inPage = bytes.readUInt16BE(page + 3);
      bytes.writeUInt16BE(0, page + 3);
    });
    const { result, ids } = salvage(file);
    expect(inPage).toBeGreaterThan(0);
    expect(ids.size).toBe(COUNT - inPage);
    expect(result.lost).toBe(inPage);
    expect(result.problems.join("\n")).toMatch(/not readable/);
  });

  it("goes over a hole of 10 million positions after a broken page in a short time", () => {
    writeLog(file, COUNT, "UPDATE events SET seq = seq + 10000000 WHERE seq > 400");
    edit(file, (bytes) => bytes.fill(0xff, pageOf(bytes, "e400"), pageOf(bytes, "e400") + PAGE));
    const start = performance.now();
    const { result, ids } = salvage(file);
    expect(performance.now() - start).toBeLessThan(5000);
    expect(ids.has("e600")).toBe(true);
    expect(result.added + result.lost).toBe(COUNT);
    expect(result.lost).toBeLessThan(10);
  });

  it("goes over a hole after a broken page when no index is readable", () => {
    writeLog(file, COUNT, "UPDATE events SET seq = seq + 10000000 WHERE seq > 400");
    const roots = [rootOf(file, "events_type"), rootOf(file, "sqlite_autoindex_events_1")];
    edit(file, (bytes) => {
      for (const at of [pageOf(bytes, "e400"), ...roots]) bytes.fill(0xff, at, at + PAGE);
    });
    const start = performance.now();
    const { result, ids } = salvage(file);
    expect(performance.now() - start).toBeLessThan(5000);
    expect(ids.has("e600")).toBe(true);
    expect(ids.size).toBeGreaterThan(COUNT - 10);
    expect(result.lostUncertain).toBe(true);
  });

  it("ends when the last position is out of the range of a log", () => {
    writeLog(file, COUNT, "UPDATE events SET seq = 9007199254740993 WHERE seq = 600");
    edit(file, (bytes) => bytes.fill(0xff, pageOf(bytes, "e300"), pageOf(bytes, "e300") + PAGE));
    const { result, ids } = salvage(file);
    expect(ids.has("e600")).toBe(true);
    expect(ids.size + result.lost).toBeGreaterThanOrEqual(COUNT);
    expect(result.lost).toBeLessThan(10);
  });
});

describe("the salvage of a file with one wrong bit", () => {
  it("has each event in the new log, or tells the loss", { timeout: 120_000 }, async () => {
    const count = 60;
    writeLog(file, count);
    const good = readFileSync(file);
    await fc.assert(
      fc.property(fc.nat(good.length * 8 - 1), (bit) => {
        const bytes = Buffer.from(good);
        const at = bit >>> 3;
        bytes.writeUInt8(bytes.readUInt8(at) ^ (1 << (bit & 7)), at);
        const broken = join(folder, "broken.db");
        writeFileSync(broken, bytes);
        let salvaged: ReturnType<typeof salvage>;
        try {
          salvaged = salvage(broken);
        } catch (error) {
          // A wrong bit in the name of the table gives an error, as a wrong option does
          expect(String(error)).toMatch(/no such table/);
          return;
        }
        const { result, ids } = salvaged;
        // A wrong bit in the id of a body can give the id of a different event, and then the log tells a conflict
        expect(ids.size + result.redacted + result.conflict + result.lost >= count || result.lostUncertain === true, JSON.stringify(result)).toBe(true);
      }),
      { seed: seedOf("salvage.one-bit"), numRuns: 1000 },
    );
  });
});
