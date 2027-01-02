// The checked copy of all the files of a folder. Each test is a probe of one class of bug: a copy of two states, a count
// of two tables from two states, a broken copy with a right name, a copy that stops at the first problem, a lost file,
// a changed byte, a WAL file in the copy, rights that are too wide, and a replaced file.
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { seedOf } from "@mark1russell7/rigor-generators";
import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "./database.ts";
import { databaseFacts } from "./folder-copy.ts";
import type { FileCopy } from "./folder-facts.ts";
import { copyFolder } from "./folder-files.ts";

const POSIX = process.platform !== "win32";
/** The user root reads each file, so a test of a file with no rights does not work for this user. */
const RIGHTS = POSIX && process.getuid?.() !== 0;
/** A file that starts as a database, and has no good page. */
const NO_DATABASE = `SQLite format 3\0${"no page ".repeat(1000)}`;
const folders: string[] = [];
const opened: DatabaseSync[] = [];

function folder(): string {
  const made = mkdtempSync(join(tmpdir(), "sqlite-folder-files-"));
  folders.push(made);
  return made;
}

/** This function makes a database with the same count of rows in two tables. Its connection stays open, so its rows stay in the WAL file. */
function store(path: string, rows: number): void {
  const db = openDatabase(path, { autocheckpointPages: 0 });
  opened.push(db);
  db.exec("CREATE TABLE debits (id INTEGER PRIMARY KEY, body TEXT); CREATE TABLE credits (id INTEGER PRIMARY KEY, body TEXT); BEGIN");
  for (const table of ["debits", "credits"]) {
    const insert = db.prepare(`INSERT INTO ${table} (body) VALUES (?)`);
    for (let row = 0; row < rows; row++) insert.run("x".repeat(200));
  }
  db.exec("COMMIT");
}

/** The step that runs one time, at the next sync of a file to the disk. The copy of a file does the sync between its write and its check. */
const sync = vi.hoisted((): { step: (() => void) | undefined; held: boolean } => ({ step: undefined, held: false }));

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const fsyncSync = (file: number): void => {
    const { step } = sync;
    sync.step = undefined;
    step?.();
    fs.fsyncSync(file);
  };
  const rmSync: typeof fs.rmSync = (path, options) => {
    if (sync.held && String(path).endsWith(".part")) throw Object.assign(new Error("EBUSY: the file is in use"), { code: "EBUSY" });
    fs.rmSync(path, options);
  };
  return { ...fs, fsyncSync, rmSync };
});

function onSync(step: () => void): void {
  sync.step = step;
}

const byName = (files: readonly FileCopy[], name: string): FileCopy | undefined => files.find((file) => file.name === name);
const mode = (path: string): number => statSync(path).mode & 0o777;

afterEach(() => {
  sync.step = undefined;
  sync.held = false;
  for (const db of opened.splice(0)) db.close();
  for (const made of folders.splice(0)) rmSync(made, { recursive: true, force: true, maxRetries: 5 });
});

it("gives a database a problem when an old WAL file comes into the target during the copy", () => {
  const from = folder();
  store(join(from, "app.db"), 1);
  const to = folder();
  onSync(() => writeFileSync(join(to, "app.db-wal"), "old"));
  const result = copyFolder(from, to);
  expect(result.ok).toBe(false);
  expect(byName(result.files, "app.db")?.problem).toContain("The file app.db-wal is already in");
  expect(readdirSync(to)).toEqual(["app.db-wal"]);
});

/** The writer: each transaction adds one row to both tables. It is plain JavaScript, because Node.js 22.13 does not strip the types of a worker. */
const WRITER = `
const { DatabaseSync } = require("node:sqlite");
const { workerData } = require("node:worker_threads");
const state = new Int32Array(workerData.state);
const db = new DatabaseSync(workerData.path);
db.exec("PRAGMA busy_timeout = 10000; PRAGMA synchronous = OFF");
const debit = db.prepare("INSERT INTO debits (body) VALUES (?)");
const credit = db.prepare("INSERT INTO credits (body) VALUES (?)");
while (Atomics.load(state, 1) === 0) {
  db.exec("BEGIN IMMEDIATE");
  debit.run("y".repeat(200));
  credit.run("y".repeat(200));
  db.exec("COMMIT");
  Atomics.add(state, 0, 1);
  Atomics.notify(state, 0);
}
db.close();
`;

/** This function starts the writer on a database, does the work while it writes, and stops it. The work gets a function that reads the count of the transactions. */
async function whileWriting(path: string, work: (written: () => number) => void): Promise<void> {
  const shared = new SharedArrayBuffer(8);
  const state = new Int32Array(shared);
  const writer = new Worker(WRITER, { eval: true, workerData: { path, state: shared } });
  const ended = new Promise<void>((resolve, reject) => {
    writer.once("error", reject);
    writer.once("exit", () => resolve());
  });
  try {
    // The writer runs when it has one transaction. A writer that does not start fails the test here.
    const first = Atomics.waitAsync(state, 0, 0, 20_000);
    expect(await Promise.race([first.value, ended.then(() => "ended")])).not.toMatch(/timed-out|ended/);
    work(() => Atomics.load(state, 0));
  } finally {
    Atomics.store(state, 1, 1);
    await ended;
  }
}

describe("copyFolder with a program that writes", () => {
  it("gives each copy one state of the database, with the same count in both tables", async () => {
    const from = folder();
    store(join(from, "ledger.db"), 2000);
    writeFileSync(join(from, "settings.json"), "{}\n");
    await whileWriting(join(from, "ledger.db"), (written) => {
      let during = 0;
      for (let round = 0; round < 5; round++) {
        const to = join(folder(), "copy");
        const before = written();
        const { ok, files } = copyFolder(from, to);
        const after = written();
        during += after - before;
        expect(ok).toBe(true);
        const { debits = -1, credits = -2 } = byName(files, "ledger.db")?.rows ?? {};
        expect(debits).toBe(credits);
        // The copy has each transaction from before its start, and none from after its end
        expect(debits).toBeGreaterThanOrEqual(2000 + before);
        expect(debits).toBeLessThanOrEqual(2000 + after + 1);
        expect(readdirSync(to)).toEqual(["ledger.db", "settings.json"]);
      }
      // With no write during the copies, the test proves nothing
      expect(during).toBeGreaterThan(0);
    });
  }, 60_000);

  it("reads the counts of databaseFacts in one read transaction", async () => {
    const from = folder();
    store(join(from, "ledger.db"), 2000);
    await whileWriting(join(from, "ledger.db"), (written) => {
      const before = written();
      for (let round = 0; round < 40; round++) {
        const { problem, rows } = databaseFacts(from, "ledger.db");
        expect(problem).toBeNull();
        expect(rows["debits"]).toBe(rows["credits"]);
      }
      expect(written()).toBeGreaterThan(before);
    });
  }, 60_000);

  it("copies the start of a file that a program appends to during the copy", () => {
    const from = folder();
    writeFileSync(join(from, "service.log"), "one\n");
    onSync(() => appendFileSync(join(from, "service.log"), "two\n"));
    const to = join(folder(), "copy");
    const { ok, files } = copyFolder(from, to);
    expect(readFileSync(join(from, "service.log"), "utf8")).toBe("one\ntwo\n");
    expect([ok, files[0]?.bytes, readFileSync(join(to, "service.log"), "utf8")]).toEqual([true, 4, "one\n"]);
  });

  it.each([
    ["writes over", (path: string): void => writeFileSync(path, "ONE\n")],
    ["makes shorter", (path: string): void => writeFileSync(path, "")],
  ])("refuses a file that a program %s during the copy", (_name, change) => {
    const from = folder();
    writeFileSync(join(from, "a.txt"), "one\n");
    writeFileSync(join(from, "b.txt"), "one\n");
    onSync(() => change(join(from, "a.txt")));
    const to = join(folder(), "copy");
    const { ok, files } = copyFolder(from, to);
    expect(ok).toBe(false);
    expect(files.map(({ name, problem }) => [name, problem])).toEqual([["a.txt", expect.stringContaining("changed during the copy")], ["b.txt", null]]);
    expect(readdirSync(to)).toEqual(["b.txt"]);
  });

  it("gives a record to a file that goes away after the list of files", () => {
    const from = folder();
    writeFileSync(join(from, "a.txt"), "one");
    writeFileSync(join(from, "b.txt"), "one");
    onSync(() => rmSync(join(from, "b.txt")));
    const to = join(folder(), "copy");
    const { ok, files } = copyFolder(from, to);
    expect(ok).toBe(false);
    expect(files[1]).toMatchObject({ name: "b.txt", kind: "file", code: "ENOENT", fault: null, bytes: 0 });
    expect(readdirSync(to)).toEqual(["a.txt"]);
  });
});

describe("copyFolder", () => {
  it("copies the databases and each other file, and gives one record for each file", () => {
    const from = folder();
    store(join(from, "ledger.db"), 3);
    writeFileSync(join(from, "settings.json"), "{}\n");
    writeFileSync(join(from, "empty"), "");
    // This name ends as a WAL file, but it has no database
    writeFileSync(join(from, "notes-wal"), "text");
    mkdirSync(join(from, "older"));
    if (POSIX) symlinkSync(join(from, "ledger.db"), join(from, "link.db"));
    expect(existsSync(join(from, "ledger.db-wal"))).toBe(true);
    const to = join(folder(), "copy");
    const { ok, files, skipped } = copyFolder(from, to);
    const good = { problem: null, fault: null, code: null };
    expect(ok).toBe(true);
    expect(files).toEqual([
      { ...good, name: "empty", kind: "file", bytes: 0, rows: {} },
      { ...good, name: "ledger.db", kind: "database", bytes: statSync(join(to, "ledger.db")).size, rows: { credits: 3, debits: 3 } },
      { ...good, name: "notes-wal", kind: "file", bytes: 4, rows: {} },
      { ...good, name: "settings.json", kind: "file", bytes: 3, rows: {} },
    ]);
    expect(skipped).toEqual(POSIX ? ["link.db", "older"] : ["older"]);
    expect(readdirSync(to)).toEqual(["empty", "ledger.db", "notes-wal", "settings.json"]);
  });

  it("keeps each byte of a file, also of a file that is larger than one read", async () => {
    await fc.assert(
      fc.property(fc.uint8Array({ maxLength: 5000 }), fc.constantFrom(1, 300, 700), (bytes, times) => {
        const from = folder();
        const content = Buffer.concat(Array.from({ length: times }, () => bytes));
        writeFileSync(join(from, "file.bin"), content);
        const to = join(folder(), "copy");
        const { ok, files } = copyFolder(from, to);
        expect(ok).toBe(true);
        expect(files[0]?.bytes).toBe(content.length);
        expect(readFileSync(join(to, "file.bin")).equals(content)).toBe(true);
      }),
      // The last example is larger than two reads
      { seed: seedOf("folder files bytes"), numRuns: 40, examples: [[new Uint8Array(3000).map((_, at) => at % 251), 700]] },
    );
  });

  it("fails as a whole for one bad database, leaves no file with its name, and copies the other files", () => {
    const from = folder();
    store(join(from, "a.db"), 2);
    writeFileSync(join(from, "b.db"), NO_DATABASE);
    store(join(from, "c.db"), 4);
    writeFileSync(join(from, "d.txt"), "text");
    const to = join(folder(), "copy");
    const { ok, files } = copyFolder(from, to);
    expect(ok).toBe(false);
    expect(files.map(({ name, fault }) => [name, fault])).toEqual([["a.db", null], ["b.db", "not-a-database"], ["c.db", null], ["d.txt", null]]);
    expect(byName(files, "b.db")).toMatchObject({ kind: "database", code: null, rows: {} });
    expect(byName(files, "b.db")?.problem).toBeTruthy();
    // No temporary file stays
    expect(readdirSync(to)).toEqual(["a.db", "c.db", "d.txt"]);
  });

  it("gives no name to a copy that does not pass its check", () => {
    const from = folder();
    store(join(from, "a.db"), 2);
    writeFileSync(join(from, "b.txt"), "text");
    const to = join(folder(), "copy");
    // The snapshot is complete here, and then its last page loses its end
    onSync(() => {
      for (const name of readdirSync(to)) truncateSync(join(to, name), statSync(join(to, name)).size - 100);
    });
    const { ok, files } = copyFolder(from, to);
    expect(ok).toBe(false);
    expect(files[0]).toMatchObject({ name: "a.db", kind: "database", problem: expect.stringContaining("the last page is cut"), rows: {} });
    expect(readdirSync(to)).toEqual(["b.txt"]);
  });

  it("does not replace a file that gets the name during the copy", () => {
    const from = folder();
    writeFileSync(join(from, "a.txt"), "new");
    writeFileSync(join(from, "b.txt"), "new");
    const to = join(folder(), "copy");
    onSync(() => writeFileSync(join(to, "a.txt"), "old"));
    const { ok, files } = copyFolder(from, to);
    expect(ok).toBe(false);
    expect(files.map(({ name, problem }) => [name, problem])).toEqual([["a.txt", expect.stringContaining("a.txt is already in")], ["b.txt", null]]);
    expect(readdirSync(to)).toEqual(["a.txt", "b.txt"]);
    expect(readFileSync(join(to, "a.txt"), "utf8")).toBe("old");
  });

  it("goes on when the temporary file of a bad copy does not go away, and tells it", () => {
    const from = folder();
    writeFileSync(join(from, "a.txt"), "one");
    writeFileSync(join(from, "b.txt"), "one");
    onSync(() => writeFileSync(join(from, "a.txt"), "two"));
    sync.held = true;
    const { ok, files } = copyFolder(from, join(folder(), "copy"));
    expect(ok).toBe(false);
    expect(files.map(({ name, problem }) => [name, problem])).toEqual([["a.txt", expect.stringMatching(/changed during the copy.*\.part stays: EBUSY/)], ["b.txt", null]]);
  });

  it.runIf(RIGHTS)("gives a record to a file that it cannot read", () => {
    const from = folder();
    writeFileSync(join(from, "a.txt"), "text");
    writeFileSync(join(from, "b.txt"), "text");
    chmodSync(join(from, "a.txt"), 0);
    const to = join(folder(), "copy");
    const { ok, files } = copyFolder(from, to);
    expect(ok).toBe(false);
    expect(files.map(({ name, code }) => [name, code])).toEqual([["a.txt", "EACCES"], ["b.txt", null]]);
    expect(readdirSync(to)).toEqual(["b.txt"]);
  });

  it.runIf(POSIX)("gives rights to the owner only, and keeps the right to start a file", () => {
    const from = folder();
    store(join(from, "a.db"), 1);
    writeFileSync(join(from, "b.sh"), "#!/bin/sh\n");
    writeFileSync(join(from, "c.txt"), "text");
    chmodSync(join(from, "b.sh"), 0o755);
    chmodSync(join(from, "c.txt"), 0o644);
    const to = join(folder(), "copy");
    copyFolder(from, to);
    expect([mode(to), mode(join(to, "a.db")), mode(join(to, "b.sh")), mode(join(to, "c.txt"))]).toEqual([0o700, 0o600, 0o700, 0o600]);
  });

  it("replaces no file, and copies nothing when one name is in use", () => {
    const from = folder();
    writeFileSync(join(from, "a.txt"), "new");
    writeFileSync(join(from, "b.txt"), "new");
    const to = folder();
    writeFileSync(join(to, "b.txt"), "old");
    expect(() => copyFolder(from, to)).toThrow(/b\.txt is already in/);
    expect(readdirSync(to)).toEqual(["b.txt"]);
    expect(readFileSync(join(to, "b.txt"), "utf8")).toBe("old");
  });

  it("throws for a folder that is not there, and gives an empty result for an empty folder", () => {
    expect(() => copyFolder(join(folder(), "gone"), join(folder(), "copy"))).toThrow(/ENOENT/);
    expect(copyFolder(folder(), join(folder(), "copy"))).toEqual({ ok: true, files: [], skipped: [] });
  });
});
