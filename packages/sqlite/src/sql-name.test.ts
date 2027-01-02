// The names of SQL objects. The drop of each object is in the tests of clearDatabase and ensureProjection.
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { checkName, dropAll, isPlainName, quoted } from "./sql-name.ts";

describe("the names of SQL objects", () => {
  it("quotes a name, and accepts only plain names", () => {
    expect(quoted('a"b')).toBe('"a""b"');
    expect(["a", "_A1", "order"].map(isPlainName)).toEqual([true, true, true]);
    expect(["", "1a", "a b", "a-b", "sqlite_a", "SQLITE_a", 'a"'].map(isPlainName)).toEqual([false, false, false, false, false, false, false]);
    expect(() => checkName("The name of a table", "a b")).toThrow(new RangeError('The name of a table must be a name of letters, digits and underscores that does not start with sqlite_, not "a b".'));
  });

  it("drops each view before the tables, and gives the names in the order of the drop", () => {
    const db = new DatabaseSync(":memory:");
    db.exec('CREATE TABLE "a ""t" (x); CREATE TABLE b (x); CREATE VIEW "z v" AS SELECT * FROM b');
    expect(dropAll(db)).toEqual(["z v", 'a "t', "b"]);
    expect(db.prepare("SELECT count(*) AS n FROM sqlite_master").get()).toEqual({ n: 0 });
    db.close();
  });
});
