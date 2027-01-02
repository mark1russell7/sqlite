import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { compareRows, specProblems, tableProblems, tableSql, tableText, type TableFieldKind, type TableSpecs } from "./tables.ts";

const SPECS = {
  sources: { key: ["at", "id"], required: { id: "text", at: "time" }, optional: { page: "url" }, unique: ["id"] },
  packages: { key: ["name"], required: { name: "text", kind: ["client", "server"] }, optional: { found: "day", note: "value" } },
  usage: {
    key: ["package", "source"],
    required: { package: "text", source: "text", value: "count" },
    optional: { place: "order" },
    references: { package: { table: "packages", field: "name" }, source: { table: "sources", field: "id" } },
  },
} satisfies TableSpecs;

const valid = () => ({
  sources: [{ id: "s1", at: "2026-11-13T06:27:24Z" }] as unknown[],
  packages: [{ name: "a", kind: "client", found: "2026-02-28" }] as unknown[],
  usage: [{ package: "a", source: "s1", value: 0, place: 1 }] as unknown[],
});

describe("tableProblems", () => {
  it("accepts valid tables", () => {
    expect(tableProblems(SPECS, valid())).toEqual([]);
  });

  it("names each bad row, field and kind", () => {
    const rows = valid();
    rows.sources.push(null, { id: " ", at: "2026-11-13T06:27:24", page: "http://example.org" });
    rows.packages.push({ name: "b", kind: "proxy", found: "2026-02-30", note: "" }, { kind: "client", constructor: 1 });
    rows.usage.push({ package: "a", source: "s2", value: 1.5, place: 0 });
    expect(tableProblems(SPECS, rows)).toEqual([
      "sources[1] is not an object.",
      "sources[2].id is not a text.",
      "sources[2].at is not a UTC time.",
      "sources[2].page is not an https URL.",
      "packages[1].kind is not one of client, server.",
      "packages[1].found is not a day YYYY-MM-DD.",
      "packages[1].note is not a value.",
      "packages[2] has no name.",
      "packages[2] has the unknown field constructor.",
      "usage[1].value is not a count.",
      "usage[1].place is not an order from 1.",
    ]);
  });

  it("finds a repeated key and a repeated unique field, and keeps keys with the separator of the message apart", () => {
    const rows = valid();
    rows.sources.push({ id: "s1", at: "2026-11-14T06:27:24Z" });
    rows.packages.push({ name: "a", kind: "server" });
    expect(tableProblems(SPECS, rows)).toEqual(["sources[1].id repeats s1.", "packages[1] repeats the key a."]);
    const pair: TableSpecs = { t: { key: ["a", "b"], required: { a: "text", b: "text" } } };
    expect(tableProblems(pair, { t: [{ a: "x | y", b: "z" }, { a: "x", b: "y | z" }] })).toEqual([]);
  });

  it("finds a reference to a row that is not there, after the fields and the keys are valid", () => {
    const rows = valid();
    rows.usage.push({ package: "b", source: "s1", value: 1 });
    expect(tableProblems(SPECS, rows)).toEqual(["usage[1].package names b, and no row of packages has it."]);
  });

  it("finds a table with no spec and a spec with no table", () => {
    const { usage, ...rest } = valid();
    expect(tableProblems(SPECS, { ...rest, other: usage })).toEqual(["The table other has no spec.", "The table usage has no rows list."]);
  });
});

describe("specProblems", () => {
  it("finds a bad key, a bad unique field and a bad reference, and the other functions refuse such specs", () => {
    const bad: TableSpecs = {
      a: { key: ["id"], required: { x: "text" }, optional: { id: "text", x: "text" }, unique: ["y"], references: { z: { table: "b", field: "n" }, x: { table: "c", field: "n" } } },
      b: { key: [], required: { n: "text" } },
    };
    expect(specProblems(bad)).toEqual([
      "a: the key field id is not a required field.",
      "a: the field x is required and optional.",
      "a: the unique field y is not a field of the table.",
      "a: the reference z is not a field of the table.",
      "a.z names b.n, and that field is not unique.",
      "a.x names the table c, and the specs do not have it.",
      "b has no key.",
    ]);
    expect(() => tableProblems(bad, {})).toThrow(/7 problems/);
    expect(() => tableSql(bad)).toThrow(/7 problems/);
  });
});

describe("tableText", () => {
  it("sorts numbers as numbers and texts by their code units, and gives the same text for each order of the rows", () => {
    const spec = { key: ["name", "order"], required: { name: "text", order: "order" } } as const;
    const rows = [{ name: "b", order: 1 }, { name: "a", order: 10 }, { name: "a", order: 9 }, { name: "B", order: 1 }];
    const text = tableText(spec, rows);
    expect(JSON.parse(text)).toEqual([rows[3], rows[2], rows[1], rows[0]]);
    expect(text.endsWith("]\n")).toBe(true);
    expect(tableText(spec, rows.toReversed())).toBe(text);
    expect(compareRows(spec, rows[0] as object, { name: "b", order: 1 })).toBe(0);
  });
});

/** This function puts the rows into the tables of SQLite, and tells if SQLite accepts all of them. */
function accepts(specs: TableSpecs, rows: Readonly<Record<string, readonly unknown[]>>): boolean {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("PRAGMA foreign_keys = ON");
    db.exec(tableSql(specs));
    db.exec("BEGIN");
    for (const [table, list] of Object.entries(rows)) {
      for (const row of list as readonly Record<string, string | number>[]) {
        const fields = Object.keys(row);
        db.prepare(`INSERT INTO "${table}" (${fields.map((f) => `"${f}"`).join(", ")}) VALUES (${fields.map(() => "?").join(", ")})`).run(...Object.values(row));
      }
    }
    db.exec("COMMIT");
    return true;
  } catch {
    return false;
  } finally {
    db.close();
  }
}

/** Texts near the edges of each kind. The text has no lone surrogate, because SQLite changes such a text. */
const texts = fc.oneof(
  fc.constantFrom("", " ", "\u00a0\u2003", "\ufeff", "a", "client", "'", "https://", "https://example.org/a", "HTTPS://example.org", "http://example.org"),
  fc.constantFrom("2026-02-28", "2026-02-29", "2024-02-29", "2026-13-01", "2026-1-1", "0000-01-01", "2026-04-31"),
  fc.constantFrom("2026-02-28T23:59:59Z", "2026-02-28T24:00:00Z", "2026-02-30T00:00:00Z", "2026-02-28T23:59:60Z", "2026-02-28T23:59:59.9999Z", "2026-02-28T23:59:59.Z", "2026-02-28T23:59:59.1xZ", "2026-02-28T23:59:59", "2026-02-28T23:59:59+00:00"),
  fc.constantFrom("\0", " \0", "a\0", "client\0", "https://\0", "2026-02-28\0", "2026-02-28T23:59:59Z\0", "2026-02-28T23:59:59.1Z\0", "2026-02-28T23:59:59.1Z\0x"),
  fc.string({ unit: "grapheme", maxLength: 4 }),
);
const integers = fc.oneof(fc.integer({ min: -2, max: 3 }), fc.maxSafeInteger(), fc.constantFrom(2 ** 53 - 1, 2 ** 53, 2 ** 60));
const isNumber = (kind: TableFieldKind): boolean => kind === "count" || kind === "order";

describe("tableSql", () => {
  it("agrees with tableProblems on each kind of field, for each value with the type of the column", async () => {
    const kinds: TableFieldKind[] = ["text", "value", "url", "day", "time", "count", "order", ["a", "client", "'"]];
    let accepted = 0;
    let refused = 0;
    for (const kind of kinds) {
      const specs: TableSpecs = { t: { key: ["id"], required: { id: "order", v: kind } } };
      await fc.assert(
        fc.property(isNumber(kind) ? integers : texts, (v) => {
          const rows = { t: [{ id: 1, v }] };
          const good = tableProblems(specs, rows).length === 0;
          expect(accepts(specs, rows)).toBe(good);
          if (good) accepted++;
          else refused++;
        }),
        { numRuns: 150 },
      );
    }
    // Both answers occur, so the property is not empty
    expect(Math.min(accepted, refused)).toBeGreaterThan(50);
  });

  it("refuses the hour 24, as tableProblems does, on each version of SQLite", () => {
    const specs: TableSpecs = { t: { key: ["id"], required: { id: "order", v: "time" } } };
    for (const [v, good] of [["2026-02-28T23:59:59Z", true], ["2026-02-28T24:00:00Z", false], ["2026-02-28T24:00:00.5Z", false]] as const) {
      const rows = { t: [{ id: 1, v }] };
      expect(tableProblems(specs, rows).length === 0, v).toBe(good);
      expect(accepts(specs, rows), v).toBe(good);
    }
  });

  it("agrees with tableProblems on the keys, the unique fields and the references, in each order of the tables", async () => {
    const small = fc.constantFrom("a", "b", "c");
    const source = fc.record({ id: small, at: fc.constantFrom("2026-11-13T06:27:24Z", "2026-11-14T06:27:24Z") });
    const usage = fc.record({ package: small, source: small, value: fc.integer({ min: 0, max: 2 }) });
    await fc.assert(
      fc.property(fc.array(source, { maxLength: 3 }), fc.array(small, { maxLength: 3 }), fc.array(usage, { maxLength: 3 }), (sources, names, uses) => {
        const rows = { usage: uses, packages: names.map((name) => ({ name, kind: "client" })), sources };
        expect(accepts(SPECS, rows)).toBe(tableProblems(SPECS, rows).length === 0);
      }),
      { numRuns: 200 },
    );
  });

  it("quotes a name and a text with quotes in them", () => {
    const specs: TableSpecs = { 'a "b"': { key: ["order"], required: { order: "order", 'x"y': ["it's"] } } };
    const db = new DatabaseSync(":memory:");
    db.exec(tableSql(specs));
    db.prepare('INSERT INTO "a ""b""" VALUES (1, ?)').run("it's");
    expect(() => db.prepare('INSERT INTO "a ""b""" VALUES (2, ?)').run("its")).toThrow(/CHECK/);
    db.close();
  });

  it("refuses two names that SQLite reads as one, a name that SQLite keeps, and a reference of an integer to a text", () => {
    const row = { id: "order" } as const;
    expect(specProblems({ Ab: { key: ["id"], required: row }, aB: { key: ["id"], required: row } })).toEqual(["The tables Ab and aB have the same name in SQLite."]);
    expect(specProblems({ t: { key: ["id"], required: row, optional: { ID: "text" } } })).toEqual(["t: the fields id and ID have the same name in SQLite."]);
    expect(specProblems({ SQLite_t: { key: ["id"], required: row } })).toEqual(["SQLite_t starts with sqlite_, and SQLite keeps such names."]);
    const other: TableSpecs = { t: { key: ["id"], required: { id: "order", of: "text" }, references: { of: { table: "u", field: "id" } } }, u: { key: ["id"], required: row } };
    expect(specProblems(other)).toEqual(["t.of names u.id, and only one of them is an integer."]);
    // SQLite ignores the case of A to Z only, so these two names differ
    const wide: TableSpecs = { é: { key: ["id"], required: row }, É: { key: ["id"], required: row } };
    expect(specProblems(wide)).toEqual([]);
    expect(accepts(wide, {})).toBe(true);
  });

  it("gives one text for each order of the fields of a row", () => {
    const spec: TableSpecs[string] = { key: ["id"], required: { id: "order", b: "text" }, optional: { a: "text" } };
    const text = tableText(spec, [{ id: 1, b: "x", a: "y" }, { id: 2, b: "z" }]);
    expect(text).toBe(tableText(spec, [{ b: "z", id: 2 }, { a: "y", b: "x", id: 1 }]));
    expect(Object.keys((JSON.parse(text) as object[])[0] as object)).toEqual(["id", "b", "a"]);
    expect(tableText(spec, [{ other: 1, b: "x", id: 1 }])).toContain("other");
  });
});

describe("the entry", () => {
  it("imports no module, so it operates in a browser", () => {
    expect(readFileSync(new URL("./tables.ts", import.meta.url), "utf8")).not.toMatch(/^\s*(?:import|export)\b[^;=()]*\bfrom\b|\bimport\s*\(|\brequire\s*\(/m);
  });
});
