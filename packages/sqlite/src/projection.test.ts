import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "./database.ts";
import { migrate, schemaVersion, userVersion } from "./migrate.ts";
import { ensureProjection } from "./projection.ts";
import { transaction } from "./transaction.ts";
import { closeQuietly } from "../test/helpers.ts";

let db: DatabaseSync;

beforeEach(() => {
  db = openDatabase(":memory:");
});

afterEach(() => {
  // Node.js before 22.15 has no isOpen. A second close() throws, and the hook ignores that error.
  closeQuietly(db);
});

const objects = (): string[] =>
  (db.prepare("SELECT type || ' ' || name AS object FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all() as { object: string }[]).map(
    (row) => row.object,
  );
const rows = (table: string): number => (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
const deferred = (): number => (db.prepare("PRAGMA defer_foreign_keys").get() as { defer_foreign_keys: number }).defer_foreign_keys;

/** The table pages_fts: a virtual table of FTS5. The SQLite of Node.js 22.13 has no FTS5, so there the table is a plain table. */
const SEARCH = ((): string => {
  const probe = openDatabase(":memory:");
  try {
    probe.exec("CREATE VIRTUAL TABLE probe USING fts5 (text)");
    return "CREATE VIRTUAL TABLE pages_fts USING fts5 (text)";
  } catch {
    return "CREATE TABLE pages_fts (text)";
  } finally {
    probe.close();
  }
})();

const SCHEMA_1 = `CREATE TABLE pages (url TEXT PRIMARY KEY, text TEXT NOT NULL); ${SEARCH}`;
const SCHEMA_2 = `CREATE TABLE pages (url TEXT PRIMARY KEY, text TEXT NOT NULL, at TEXT); ${SEARCH}`;

describe("ensureProjection", () => {
  it("makes the schema in a new file, and gives rebuilt", () => {
    expect(ensureProjection(db, SCHEMA_1, { version: 1 })).toEqual({ rebuilt: true, from: 0 });
    expect(userVersion(db)).toBe(1);
    expect(objects()).toContain("table pages");
  });

  it("keeps a file of the same version and its rows", () => {
    ensureProjection(db, SCHEMA_1, { version: 1 });
    db.exec("INSERT INTO pages VALUES ('a', 'one')");
    expect(ensureProjection(db, SCHEMA_1, { version: 1 })).toEqual({ rebuilt: false, from: 1 });
    expect(rows("pages")).toBe(1);
  });

  it("opens a file of an older or a newer version empty, with its virtual tables and views", () => {
    ensureProjection(db, SCHEMA_1, { version: 1 });
    db.exec("INSERT INTO pages VALUES ('a', 'one'); INSERT INTO pages_fts VALUES ('one'); CREATE VIEW recent AS SELECT url FROM pages");
    expect(ensureProjection(db, SCHEMA_2, { version: 2 })).toEqual({ rebuilt: true, from: 1 });
    expect(rows("pages")).toBe(0);
    expect(rows("pages_fts")).toBe(0);
    expect(objects()).not.toContain("view recent");
    expect(userVersion(db)).toBe(2);

    db.exec("INSERT INTO pages VALUES ('b', 'two', NULL)");
    expect(ensureProjection(db, SCHEMA_1, { version: 1 })).toEqual({ rebuilt: true, from: 2 });
    expect(rows("pages")).toBe(0);
    expect(userVersion(db)).toBe(1);
  });

  it("opens empty when the check of the file gives false", () => {
    ensureProjection(db, SCHEMA_1, { version: 1 });
    db.exec("INSERT INTO pages VALUES ('a', 'one')");
    const check = (conn: DatabaseSync): boolean => conn.prepare("SELECT 1 FROM sqlite_master WHERE name = 'meta'").get() !== undefined;
    expect(ensureProjection(db, `${SCHEMA_1}; CREATE TABLE meta (k TEXT)`, { version: 1, check })).toEqual({ rebuilt: true, from: 1 });
    expect(rows("pages")).toBe(0);
    expect(ensureProjection(db, SCHEMA_1, { version: 1, check })).toEqual({ rebuilt: false, from: 1 });
  });

  it("removes only the tables of a part, and keeps the tables and the version of the app", () => {
    migrate(db, ["CREATE TABLE notes (id TEXT PRIMARY KEY)"]);
    db.exec("INSERT INTO notes VALUES ('n1')");
    const options = { version: 1, part: "search", tables: ["pages", "pages_fts"] };
    expect(ensureProjection(db, SCHEMA_1, options)).toEqual({ rebuilt: true, from: 0 });
    db.exec("INSERT INTO pages VALUES ('a', 'one')");
    expect(ensureProjection(db, SCHEMA_2, { ...options, version: 2 })).toEqual({ rebuilt: true, from: 1 });
    expect(rows("pages")).toBe(0);
    expect(rows("notes")).toBe(1);
    expect(schemaVersion(db, "search")).toBe(2);
    expect(userVersion(db)).toBe(1);
  });

  it("is a savepoint in a transaction of the caller, and rolls back with it", () => {
    ensureProjection(db, SCHEMA_1, { version: 1 });
    db.exec("INSERT INTO pages VALUES ('a', 'one')");
    expect(() =>
      transaction(db, () => {
        expect(ensureProjection(db, SCHEMA_2, { version: 2 }).rebuilt).toBe(true);
        throw new Error("the caller fails");
      }),
    ).toThrow("the caller fails");
    expect(userVersion(db)).toBe(1);
    expect(rows("pages")).toBe(1);
  });

  it("rolls back a schema that fails, and keeps the old projection", () => {
    ensureProjection(db, SCHEMA_1, { version: 1 });
    db.exec("INSERT INTO pages VALUES ('a', 'one')");
    expect(() => ensureProjection(db, "CREATE TABLE pages (", { version: 2 })).toThrow();
    expect(userVersion(db)).toBe(1);
    expect(rows("pages")).toBe(1);
  });

  it("rebuilds tables with foreign keys in any order, and the commit sets the deferred checks off", () => {
    db.exec("PRAGMA foreign_keys = ON");
    const schema = "CREATE TABLE docs (id TEXT PRIMARY KEY); CREATE TABLE chunks (id TEXT PRIMARY KEY, doc TEXT NOT NULL REFERENCES docs (id))";
    const fill = (): void => db.exec("INSERT INTO docs VALUES ('d'); INSERT INTO chunks VALUES ('c', 'd')");
    const options = { version: 1, part: "index", tables: ["docs", "chunks"] };
    ensureProjection(db, schema, options);
    fill();
    expect(() => db.exec("DROP TABLE docs")).toThrow(/FOREIGN KEY/);
    expect(ensureProjection(db, schema, { ...options, version: 2 }).rebuilt).toBe(true);
    expect(rows("chunks")).toBe(0);
    fill();
    expect(ensureProjection(db, schema, { version: 3 }).rebuilt).toBe(true);
    expect(rows("docs")).toBe(0);
    expect(deferred()).toBe(0);
  });

  it("keeps the deferred checks of a caller on", () => {
    db.exec("PRAGMA foreign_keys = ON");
    transaction(db, () => {
      db.exec("PRAGMA defer_foreign_keys = ON");
      ensureProjection(db, SCHEMA_1, { version: 1 });
      expect(deferred()).toBe(1);
    });
  });

  it("stops its commit, or the commit of a caller, when a row out of the part refers to a row of the part", () => {
    db.exec("PRAGMA foreign_keys = ON");
    const schema = "CREATE TABLE docs (id TEXT PRIMARY KEY)";
    const options = { version: 1, part: "index", tables: ["docs"] };
    ensureProjection(db, schema, options);
    db.exec("CREATE TABLE notes (doc TEXT REFERENCES docs (id)); INSERT INTO docs VALUES ('d'); INSERT INTO notes VALUES ('d')");
    expect(() => ensureProjection(db, schema, { ...options, version: 2 })).toThrow(/FOREIGN KEY/);
    expect(() => transaction(db, () => ensureProjection(db, schema, { ...options, version: 2 }))).toThrow(/FOREIGN KEY/);
    expect(schemaVersion(db, "index")).toBe(1);
    expect(rows("docs")).toBe(1);
    expect(deferred()).toBe(0);
  });

  it("refuses a rebuild that deletes or changes rows out of the part through a foreign key", () => {
    db.exec("PRAGMA foreign_keys = ON");
    const schema = "CREATE TABLE docs (id TEXT PRIMARY KEY)";
    const options = { version: 1, part: "index", tables: ["docs"] };
    for (const action of ["CASCADE", "SET NULL", "SET DEFAULT"]) {
      // The first rebuild makes the table, thus no row can go.
      db.exec(`CREATE TABLE notes (id TEXT, doc TEXT REFERENCES Docs (id) ON DELETE ${action})`);
      expect(ensureProjection(db, schema, options).rebuilt).toBe(true);
      db.exec("INSERT INTO docs VALUES ('d'); INSERT INTO notes VALUES ('n', 'd')");
      expect(() => ensureProjection(db, schema, { ...options, version: 2 }), action).toThrow(`The table notes refers to the table docs of the projection with ON DELETE ${action}`);
      expect({ ...db.prepare("SELECT id, doc FROM notes").get() }).toEqual({ id: "n", doc: "d" });
      expect(schemaVersion(db, "index")).toBe(1);
      // With the foreign keys off, a drop does no action.
      db.exec("PRAGMA foreign_keys = OFF");
      expect(ensureProjection(db, schema, { ...options, version: 2 }).rebuilt).toBe(true);
      expect(rows("notes")).toBe(1);
      db.exec("DROP TABLE notes; DROP TABLE docs; DROP TABLE schema_versions; PRAGMA foreign_keys = ON");
    }
  });

  it("rebuilds tables of a part that refer to each other with ON DELETE CASCADE", () => {
    db.exec("PRAGMA foreign_keys = ON");
    const schema = "CREATE TABLE docs (id TEXT PRIMARY KEY); CREATE TABLE chunks (doc TEXT REFERENCES docs (id) ON DELETE CASCADE)";
    const options = { version: 1, part: "index", tables: ["DOCS", "chunks"] };
    ensureProjection(db, schema, options);
    db.exec("INSERT INTO docs VALUES ('d'); INSERT INTO chunks VALUES ('d')");
    expect(ensureProjection(db, schema, { ...options, version: 2 }).rebuilt).toBe(true);
    expect(rows("chunks")).toBe(0);
  });

  it("refuses a bad version, a part without tables and a bad table name", () => {
    expect(() => ensureProjection(db, SCHEMA_1, { version: 0 })).toThrow(RangeError);
    expect(() => ensureProjection(db, SCHEMA_1, { version: 1.5 })).toThrow(RangeError);
    expect(() => ensureProjection(db, SCHEMA_1, { version: 1, part: "search" })).toThrow(/needs the list of its tables/);
    expect(() => ensureProjection(db, SCHEMA_1, { version: 1, part: "search", tables: ["sqlite_master"] })).toThrow(RangeError);
    expect(objects()).toEqual([]);
  });

  it("takes no write lock for a file of the same version", () => {
    const folder = mkdtempSync(join(tmpdir(), "sqlite-projection-"));
    const path = join(folder, "a.db");
    const first = openDatabase(path);
    const second = openDatabase(path);
    try {
      ensureProjection(first, "CREATE TABLE t (x)", { version: 1 });
      first.exec("BEGIN IMMEDIATE");
      expect(ensureProjection(second, "CREATE TABLE t (x)", { version: 1, check: () => true })).toEqual({ rebuilt: false, from: 1 });
      expect(() => ensureProjection(second, "CREATE TABLE t (x)", { version: 2 })).toThrow(/locked/);
    } finally {
      second.close();
      first.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("refuses a version that SQLite cannot keep, and keeps a large version of a part", () => {
    expect(() => ensureProjection(db, "CREATE TABLE t (x)", { version: 2 ** 31 })).toThrow(RangeError);
    expect(() => ensureProjection(db, "CREATE TABLE t (x)", { version: 2 ** 53, part: "p", tables: ["t"] })).toThrow(RangeError);
    expect(ensureProjection(db, "CREATE TABLE t (x)", { version: 2 ** 31 - 1 }).rebuilt).toBe(true);
    expect(ensureProjection(db, "CREATE TABLE t (x)", { version: 2 ** 31 - 1 }).rebuilt).toBe(false);
    expect(ensureProjection(db, "CREATE TABLE u (x)", { version: 2 ** 31, part: "p", tables: ["u"] }).rebuilt).toBe(true);
    expect(ensureProjection(db, "CREATE TABLE u (x)", { version: 2 ** 31, part: "p", tables: ["u"] }).rebuilt).toBe(false);
  });

  it("refuses an async schema, and keeps the old projection", () => {
    ensureProjection(db, "CREATE TABLE t (x)", { version: 1 });
    expect(() => ensureProjection(db, (async () => Promise.reject(new Error("late"))) as never, { version: 2 })).toThrow(TypeError);
    expect(userVersion(db)).toBe(1);
    expect(objects()).toEqual(["table t"]);
  });
});
