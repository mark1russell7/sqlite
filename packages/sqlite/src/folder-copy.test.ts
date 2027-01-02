// The checked copy of the databases of a folder. Each test is a probe of one class of bug: a copy with no rows of the WAL
// file, a settings file in the copy, rights that are too wide, a replaced file, a broken copy that reads as good, a table
// that the counts leave out, and an error with no name of its database.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "./database.ts";
import { sqliteFault } from "./faults.ts";
import { checkDatabases, copyDatabases, databaseFacts, databaseNames, fileKind } from "./folder-copy.ts";
import { copyFolder } from "./folder-files.ts";
import { checkIntegrity, snapshot } from "./recovery.ts";

const POSIX = process.platform !== "win32";
/** The SQLite of Node.js 22.13 has no FTS5, so the test of a text index does not start there. */
const FTS5 = ((): boolean => {
  const probe = new DatabaseSync(":memory:");
  try {
    probe.exec("CREATE VIRTUAL TABLE probe USING fts5 (text)");
    return true;
  } catch {
    return false;
  } finally {
    probe.close();
  }
})();
/** A file that starts as a database, and has no good page. */
const NO_DATABASE = `SQLite format 3\0${"no page ".repeat(1000)}`;
const folders: string[] = [];
const opened: DatabaseSync[] = [];

function folder(): string {
  const made = mkdtempSync(join(tmpdir(), "sqlite-folder-copy-"));
  folders.push(made);
  return made;
}

afterEach(() => {
  for (const db of opened.splice(0)) db.close();
  for (const made of folders.splice(0)) rmSync(made, { recursive: true, force: true, maxRetries: 5 });
});

/** This function makes a database with rows. Its connection stays open, so its rows stay in the WAL file. */
function store(path: string, rows = 500): DatabaseSync {
  const db = openDatabase(path, { autocheckpointPages: 0 });
  opened.push(db);
  db.exec("CREATE TABLE logs (id INTEGER PRIMARY KEY, body TEXT); CREATE TABLE spans (id INTEGER PRIMARY KEY)");
  const insert = db.prepare("INSERT INTO logs (body) VALUES (?)");
  for (let row = 0; row < rows; row++) insert.run("x".repeat(200));
  return db;
}

const mode = (path: string): number => statSync(path).mode & 0o777;

describe("databaseNames", () => {
  it("finds a database by its first bytes, in alphabetical sequence, and leaves out each other entry", () => {
    const from = folder();
    store(join(from, "b.db"), 1);
    store(join(from, "a-name-with-no-suffix"), 1);
    writeFileSync(join(from, "settings.txt"), "the settings of the program\n");
    writeFileSync(join(from, "short.db"), "SQLite");
    writeFileSync(join(from, "empty.db"), "");
    mkdirSync(join(from, "folder.db"));
    if (POSIX) symlinkSync(join(from, "b.db"), join(from, "link.db"));
    expect(databaseNames(from)).toEqual(["a-name-with-no-suffix", "b.db"]);
  });
});

describe("databaseFacts", () => {
  it("counts the rows of each table, also of a table with a name near the names of SQLite", () => {
    const from = folder();
    const db = store(join(from, "a.db"), 2);
    const names = ["sqliteish", "__proto__", 'a "quoted" name', "Übung"];
    for (const name of names) {
      const quoted = `"${name.replaceAll('"', '""')}"`;
      db.exec(`CREATE TABLE ${quoted} (x); INSERT INTO ${quoted} VALUES (1), (2), (3)`);
    }
    // AUTOINCREMENT makes the own table sqlite_sequence
    db.exec("CREATE TABLE counted (id INTEGER PRIMARY KEY AUTOINCREMENT)");
    const { rows, problem, fault } = databaseFacts(from, "a.db");
    expect({ problem, fault }).toEqual({ problem: null, fault: null });
    expect(new Map(Object.entries(rows))).toEqual(new Map([["logs", 2], ["spans", 0], ["counted", 0], ...names.map((name): [string, number] => [name, 3])]));
  });

  it.runIf(FTS5)("gives the tables of a text index, and not the virtual table", () => {
    const from = folder();
    const db = store(join(from, "a.db"), 0);
    db.exec("CREATE VIRTUAL TABLE texts USING fts5(body); INSERT INTO texts VALUES ('one'), ('two')");
    const { rows } = databaseFacts(from, "a.db");
    expect(rows["texts_content"]).toBe(2);
    expect(Object.hasOwn(rows, "texts")).toBe(false);
  });

  it("gives the kind of the fault of a file that is not a database, and throws for a file that is not there", () => {
    const from = folder();
    writeFileSync(join(from, "a.db"), NO_DATABASE);
    expect(databaseFacts(from, "a.db")).toMatchObject({ name: "a.db", fault: "not-a-database", rows: {} });
    expect(() => databaseFacts(from, "gone.db")).toThrow(/ENOENT/);
  });
});

describe("copyDatabases", () => {
  it("copies each database in use with the rows of its WAL file, and copies no other file", () => {
    const from = folder();
    const db = store(join(from, "store.db"));
    store(join(from, "other.db"), 3);
    writeFileSync(join(from, "settings.txt"), "the settings of the program\n");
    expect(statSync(join(from, "store.db-wal")).size).toBeGreaterThan(0);
    const to = join(folder(), "copy");
    const facts = copyDatabases(from, to);
    expect(facts.map(({ name, problem, fault, rows }) => ({ name, problem, fault, rows }))).toEqual([
      { name: "other.db", problem: null, fault: null, rows: { logs: 3, spans: 0 } },
      { name: "store.db", problem: null, fault: null, rows: { logs: 500, spans: 0 } },
    ]);
    for (const { name, bytes } of facts) expect(statSync(join(to, name)).size).toBe(bytes);
    // The copies need no second file, so a person can move each one alone
    expect(readdirSync(to).sort()).toEqual(["other.db", "store.db"]);
    // A later write goes to the source only
    db.exec("INSERT INTO spans DEFAULT VALUES");
    expect(databaseFacts(to, "store.db").rows["spans"]).toBe(0);
    expect(checkDatabases(to)).toEqual(facts);
  });

  it.runIf(POSIX)("gives owner-only rights to a new folder and to each copy, also in a folder with wide rights", () => {
    const from = folder();
    store(join(from, "store.db"), 1);
    chmodSync(join(from, "store.db"), 0o644);
    const made = join(folder(), "copy");
    copyDatabases(from, made);
    expect([mode(made), mode(join(made, "store.db"))]).toEqual([0o700, 0o600]);
    const wide = folder();
    chmodSync(wide, 0o755);
    copyDatabases(from, wide);
    expect([mode(wide), mode(join(wide, "store.db"))]).toEqual([0o755, 0o600]);
  });

  it("replaces no file, and copies nothing when one name is in use", () => {
    const from = folder();
    store(join(from, "a.db"), 1);
    store(join(from, "b.db"), 1);
    const to = folder();
    writeFileSync(join(to, "b.db"), "the store of the target");
    expect(() => copyDatabases(from, to)).toThrow(/The file b\.db is already in/);
    expect(readFileSync(join(to, "b.db"), "utf8")).toBe("the store of the target");
    expect(readdirSync(to)).toEqual(["b.db"]);
    expect(() => copyDatabases(from, from)).toThrow(/is already in/);
  });

  it("names the database of a copy that fails, keeps the fault of SQLite, and leaves no part of that copy", () => {
    const from = folder();
    store(join(from, "a.db"), 1);
    writeFileSync(join(from, "b.db"), NO_DATABASE);
    const to = folder();
    let caught: unknown;
    try {
      copyDatabases(from, to);
    } catch (error) {
      caught = error;
    }
    expect(String(caught)).toContain("The copy of b.db failed");
    expect(sqliteFault(caught)?.kind).toBe("not-a-database");
    expect(readdirSync(to)).toEqual(["a.db"]);
  });

  it("gives an empty list for a folder with no database", () => {
    const to = join(folder(), "copy");
    expect(copyDatabases(folder(), to)).toEqual([]);
    expect(existsSync(to)).toBe(true);
  });
});

describe("checkDatabases", () => {
  it("gives the problem of a copy that did not come complete, and no count", () => {
    const from = folder();
    store(join(from, "store.db"));
    const to = join(folder(), "copy");
    copyDatabases(from, to);
    truncateSync(join(to, "store.db"), 16_384);
    const [facts, ...others] = checkDatabases(to);
    expect(others).toEqual([]);
    expect(facts).toMatchObject({ name: "store.db", bytes: 16_384, fault: "corrupt", rows: {} });
    expect(facts?.problem).toBeTruthy();
  });

  it("finds a cut in the last page, which the integrity check of SQLite reads as good", () => {
    const from = folder();
    store(join(from, "store.db"), 200);
    const to = join(folder(), "copy");
    const [whole] = copyDatabases(from, to);
    truncateSync(join(to, "store.db"), (whole?.bytes ?? 0) - 1);
    const db = openDatabase(join(to, "store.db"), { readOnly: true });
    opened.push(db);
    expect(checkIntegrity(db).ok).toBe(true);
    expect(checkDatabases(to)).toMatchObject([{ fault: "corrupt", problem: expect.stringContaining("the last page is cut"), rows: {} }]);
  });

  it("finds a wrong byte in an index, also when each count of rows is readable", () => {
    const from = folder();
    const db = openDatabase(join(from, "store.db"));
    db.exec("CREATE TABLE names (name TEXT); CREATE INDEX names_name ON names (name); INSERT INTO names VALUES ('marker')");
    db.close();
    const bytes = readFileSync(join(from, "store.db"));
    // The table has the text one time, and the index has it one time
    bytes.write("X", bytes.lastIndexOf("marker"), "latin1");
    writeFileSync(join(from, "store.db"), bytes);
    expect(checkDatabases(from)).toMatchObject([{ fault: "corrupt", problem: expect.stringContaining("names_name"), rows: {} }]);
  });

  it("finds each cut of a copy at a random size", async () => {
    const from = folder();
    store(join(from, "store.db"), 200);
    const to = join(folder(), "copy");
    copyDatabases(from, to);
    const whole = readFileSync(join(to, "store.db"));
    // The first 16 bytes stay. A cut that loses them makes a file that is not in the list, so its name is missing.
    await fc.assert(
      fc.property(fc.integer({ min: 16, max: whole.length - 1 }), (size) => {
        writeFileSync(join(to, "store.db"), whole.subarray(0, size));
        const [facts] = checkDatabases(to);
        expect(facts?.bytes).toBe(size);
        expect(facts?.problem).not.toBeNull();
      }),
      { seed: 20261225, numRuns: 60 },
    );
  });
});

describe("a target with an old file of a database", () => {
  it.each(["-wal", "-shm", "-journal"])("copies nothing when the target has the %s file of a database", (end) => {
    const from = folder();
    store(join(from, "app.db"), 1);
    const to = folder();
    writeFileSync(join(to, `app.db${end}`), "old");
    expect(() => copyDatabases(from, to)).toThrow(`The file app.db${end} is already in`);
    expect(() => copyFolder(from, to)).toThrow(`The file app.db${end} is already in`);
    expect(readdirSync(to)).toEqual([`app.db${end}`]);
  });
});

describe("the mode of snapshot", () => {
  it.runIf(POSIX)("is on the file before the first byte of the copy", () => {
    const from = folder();
    const db = store(join(from, "store.db"), 1);
    const to = folder();
    let atStart: { readonly rights: number; readonly bytes: number } | undefined;
    // The connection reads the rights of the temporary file directly before the copy starts
    const watched = {
      prepare: (sql: string) => ({
        run: (path: string) => {
          atStart = { rights: mode(path), bytes: statSync(path).size };
          return db.prepare(sql).run(path);
        },
      }),
    } as unknown as DatabaseSync;
    snapshot(watched, join(to, "copy.db"), { mode: 0o600 });
    expect(atStart).toEqual({ rights: 0o600, bytes: 0 });
    expect(mode(join(to, "copy.db"))).toBe(0o600);
    expect(readdirSync(to)).toEqual(["copy.db"]);
  });
});

describe("a file that the process cannot read, and a lock", () => {
  const canHide = POSIX && process.getuid?.() !== 0;

  it.runIf(canHide)("does not stop the check or the copy of the different databases", () => {
    const from = folder();
    store(join(from, "a.db"), 1);
    store(join(from, "c.db"), 2);
    writeFileSync(join(from, "b.db"), "hidden");
    chmodSync(join(from, "b.db"), 0);
    expect(databaseNames(from)).toEqual(["a.db", "b.db", "c.db"]);
    const facts = checkDatabases(from);
    expect(facts.map(({ name, problem }) => [name, problem === null])).toEqual([["a.db", true], ["b.db", false], ["c.db", true]]);
    const to = join(folder(), "copy");
    expect(copyDatabases(from, to).map(({ name, problem }) => [name, problem === null])).toEqual([["a.db", true], ["b.db", false], ["c.db", true]]);
    expect(readdirSync(to)).toEqual(["a.db", "c.db"]);
  });

  it("gives the kind of each file with no error", () => {
    const from = folder();
    store(join(from, "a.db"), 1);
    writeFileSync(join(from, "note.txt"), "text");
    expect(fileKind(join(from, "a.db"))).toBe("database");
    expect(fileKind(join(from, "note.txt"))).toBe("file");
    expect(fileKind(join(from, "missing.db"))).toBe("gone");
  });

  it("waits for a lock only for the time of busyTimeoutMs, and gives the fault busy", () => {
    const from = folder();
    const db = new DatabaseSync(join(from, "a.db"));
    opened.push(db);
    db.exec("PRAGMA journal_mode = DELETE; CREATE TABLE t (x); BEGIN EXCLUSIVE");
    const start = performance.now();
    expect(checkDatabases(from, { busyTimeoutMs: 20 })).toMatchObject([{ name: "a.db", fault: "busy" }]);
    expect(databaseFacts(from, "a.db", { busyTimeoutMs: 20 }).fault).toBe("busy");
    // The default of a connection is 5 seconds for each of the two
    expect(performance.now() - start).toBeLessThan(4000);
  });
});
