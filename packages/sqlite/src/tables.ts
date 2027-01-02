/**
 * This entry has the schema of tables as data. A table is a list of flat JSON objects, for example the rows of one JSON
 * file in git. A spec gives the kind of each field, the key, the unique fields and the references between the tables.
 * `tableProblems` checks the rows, `tableText` gives their canonical text, and `tableSql` gives the tables of SQLite with
 * the same rules. This entry imports no module of Node.js, so it operates in a browser too.
 *
 * @packageDocumentation
 */

/**
 * The kind of a field. A list gives the permitted texts. The other kinds are:
 *
 * - `text`: a string with one or more characters that are not white space.
 * - `value`: a string with one or more characters.
 * - `url`: a string that starts with `https://`.
 * - `day`: a day of the calendar, `YYYY-MM-DD`.
 * - `time`: a UTC time, `YYYY-MM-DDTHH:MM:SSZ`, with or without a fraction of the second.
 * - `count`: an integer from 0.
 * - `order`: an integer from 1.
 */
export type TableFieldKind = "text" | "value" | "url" | "day" | "time" | "count" | "order" | readonly string[];

/** The place that a reference names: a field of a table. The field is the full key of the table, or one of its `unique` fields. */
export interface TableReference {
  readonly table: string;
  readonly field: string;
}

/** The schema of one table. */
export interface TableSpec {
  /** The fields that make the key. Each one is a field of `required`. No two rows have the same key. The order of the rows is the order of the key. */
  readonly key: readonly string[];
  readonly required: Readonly<Record<string, TableFieldKind>>;
  readonly optional?: Readonly<Record<string, TableFieldKind>>;
  /** The fields whose values are different in each row that has the field. A key of one field is not in this list. */
  readonly unique?: readonly string[];
  /** The fields whose value is a value of a field of a table. */
  readonly references?: Readonly<Record<string, TableReference>>;
}

/** The schema of each table, by the name of the table. */
export type TableSpecs = Readonly<Record<string, TableSpec>>;

type Row = Readonly<Record<string, unknown>>;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?Z$/;
/** The white space that `trim` of JavaScript removes, as code points. The function `trim` of SQLite gets the same list. */
const SPACES = [9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279];

/** This function tells if a UTC time with no fraction is a time of the calendar. `Date` changes February 30 to March 2, so the text differs. */
function isCalendarTime(seconds: string): boolean {
  const at = Date.parse(`${seconds}Z`);
  return !Number.isNaN(at) && new Date(at).toISOString().slice(0, 19) === seconds;
}

function valueProblem(value: unknown, kind: TableFieldKind): string | null {
  if (typeof kind !== "string") return kind.includes(value as string) ? null : `is not one of ${kind.join(", ")}`;
  switch (kind) {
    case "text":
      return typeof value === "string" && value.trim() !== "" ? null : "is not a text";
    case "value":
      return typeof value === "string" && value !== "" ? null : "is not a value";
    case "url":
      return typeof value === "string" && value.startsWith("https://") ? null : "is not an https URL";
    case "day":
      return typeof value === "string" && DAY.test(value) && isCalendarTime(`${value}T00:00:00`) ? null : "is not a day YYYY-MM-DD";
    case "time": {
      const seconds = typeof value === "string" ? TIME.exec(value)?.[1] : undefined;
      return seconds !== undefined && isCalendarTime(seconds) ? null : "is not a UTC time";
    }
    case "count":
      return Number.isSafeInteger(value) && (value as number) >= 0 ? null : "is not a count";
    case "order":
      return Number.isSafeInteger(value) && (value as number) >= 1 ? null : "is not an order from 1";
  }
}

function fieldKind(spec: TableSpec, field: string): TableFieldKind | undefined {
  if (Object.hasOwn(spec.required, field)) return spec.required[field];
  return spec.optional !== undefined && Object.hasOwn(spec.optional, field) ? spec.optional[field] : undefined;
}

/** This function gives the values of the key of a row as one text, for a message. */
export function tableKey(spec: TableSpec, row: object): string {
  return spec.key.map((field) => String((row as Row)[field])).join(" | ");
}

/** This function tells if the column of a kind is an integer. The column of each other kind is a text. */
function isInteger(kind: TableFieldKind | undefined): boolean {
  return kind === "count" || kind === "order";
}

/** This function gives each pair of names that differ only in their case. SQLite ignores only the case of A to Z. */
function sameNames(names: readonly string[]): [string, string][] {
  const seen = new Map<string, string>();
  const pairs: [string, string][] = [];
  for (const each of names) {
    const key = each.replaceAll(/[A-Z]/g, (letter) => letter.toLowerCase());
    const earlier = seen.get(key);
    if (earlier === undefined) seen.set(key, each);
    else pairs.push([earlier, each]);
  }
  return pairs;
}

/**
 * This function checks the specs themselves. It gives one text for each problem. Each key field is in `required`. Each
 * unique field and each reference is a field of the table. A reference names a field that is unique in its table, and both
 * fields are integers or both are texts.
 *
 * SQLite compares names with no regard to case, and it keeps the names that start with `sqlite_`. Thus two names of tables or
 * of fields must differ in more than their case, and no table has such a start.
 */
export function specProblems(specs: TableSpecs): string[] {
  const problems: string[] = [];
  for (const [first, second] of sameNames(Object.keys(specs))) problems.push(`The tables ${first} and ${second} have the same name in SQLite.`);
  for (const [table, spec] of Object.entries(specs)) {
    if (/^sqlite_/i.test(table)) problems.push(`${table} starts with sqlite_, and SQLite keeps such names.`);
    for (const [first, second] of sameNames(Object.keys({ ...spec.required, ...spec.optional }))) problems.push(`${table}: the fields ${first} and ${second} have the same name in SQLite.`);
    if (spec.key.length === 0) problems.push(`${table} has no key.`);
    for (const field of spec.key) if (!Object.hasOwn(spec.required, field)) problems.push(`${table}: the key field ${field} is not a required field.`);
    for (const field of Object.keys(spec.optional ?? {})) if (Object.hasOwn(spec.required, field)) problems.push(`${table}: the field ${field} is required and optional.`);
    for (const field of spec.unique ?? []) if (fieldKind(spec, field) === undefined) problems.push(`${table}: the unique field ${field} is not a field of the table.`);
    for (const [field, to] of Object.entries(spec.references ?? {})) {
      if (fieldKind(spec, field) === undefined) problems.push(`${table}: the reference ${field} is not a field of the table.`);
      const target = Object.hasOwn(specs, to.table) ? specs[to.table] : undefined;
      if (target === undefined) problems.push(`${table}.${field} names the table ${to.table}, and the specs do not have it.`);
      else if (!(target.key.length === 1 && target.key[0] === to.field) && !(target.unique ?? []).includes(to.field)) {
        problems.push(`${table}.${field} names ${to.table}.${to.field}, and that field is not unique.`);
      } else if (isInteger(fieldKind(spec, field)) !== isInteger(fieldKind(target, to.field))) {
        problems.push(`${table}.${field} names ${to.table}.${to.field}, and only one of them is an integer.`);
      }
    }
  }
  return problems;
}

/**
 * This function checks the rows of each table against its spec. It gives one text for each problem, and an empty list for
 * valid tables. It checks the fields and the keys first. Only rows with valid fields and keys get the check of their
 * references. A table that `rows` does not have is a problem, and so is a table with no spec. It throws an error for a
 * spec that is not valid.
 */
export function tableProblems(specs: TableSpecs, rows: Readonly<Record<string, readonly unknown[]>>): string[] {
  refuseBadSpecs(specs);
  const problems: string[] = [];
  for (const table of Object.keys(rows)) if (!Object.hasOwn(specs, table)) problems.push(`The table ${table} has no spec.`);
  for (const [table, spec] of Object.entries(specs)) {
    const list = Object.hasOwn(rows, table) ? rows[table] : undefined;
    if (list === undefined) {
      problems.push(`The table ${table} has no rows list.`);
      continue;
    }
    const keys = new Set<string>();
    const values = new Map((spec.unique ?? []).map((field) => [field, new Set<unknown>()]));
    list.forEach((row, index) => {
      const where = `${table}[${String(index)}]`;
      if (typeof row !== "object" || row === null || Array.isArray(row)) {
        problems.push(`${where} is not an object.`);
        return;
      }
      const record = row as Row;
      for (const field of Object.keys(spec.required)) if (!Object.hasOwn(record, field)) problems.push(`${where} has no ${field}.`);
      for (const [field, value] of Object.entries(record)) {
        const kind = fieldKind(spec, field);
        const problem = kind === undefined ? undefined : valueProblem(value, kind);
        if (problem === undefined) problems.push(`${where} has the unknown field ${field}.`);
        else if (problem !== null) problems.push(`${where}.${field} ${problem}.`);
      }
      // A JSON list keeps two keys apart when a value has the separator of the message in it
      const key = JSON.stringify(spec.key.map((field) => record[field] ?? null));
      if (keys.has(key)) problems.push(`${where} repeats the key ${tableKey(spec, record)}.`);
      keys.add(key);
      for (const [field, seen] of values) {
        if (!Object.hasOwn(record, field)) continue;
        if (seen.has(record[field])) problems.push(`${where}.${field} repeats ${String(record[field])}.`);
        seen.add(record[field]);
      }
    });
  }
  return problems.length > 0 ? problems : referenceProblems(specs, rows as Readonly<Record<string, readonly Row[]>>);
}

function referenceProblems(specs: TableSpecs, rows: Readonly<Record<string, readonly Row[]>>): string[] {
  const problems: string[] = [];
  for (const [table, spec] of Object.entries(specs)) {
    for (const [field, to] of Object.entries(spec.references ?? {})) {
      const known = new Set((rows[to.table] ?? []).map((row) => row[to.field]));
      (rows[table] ?? []).forEach((row, index) => {
        if (Object.hasOwn(row, field) && !known.has(row[field])) problems.push(`${table}[${String(index)}].${field} names ${String(row[field])}, and no row of ${to.table} has it.`);
      });
    }
  }
  return problems;
}

function refuseBadSpecs(specs: TableSpecs): void {
  const problems = specProblems(specs);
  if (problems.length > 0) throw new TypeError(`The table specs have ${String(problems.length)} problems:\n${problems.join("\n")}`);
}

/** This function compares two rows by the key of the table. Two numbers compare as numbers, and all other values compare as texts. */
export function compareRows(spec: TableSpec, a: object, b: object): number {
  for (const field of spec.key) {
    const x = (a as Row)[field];
    const y = (b as Row)[field];
    if (typeof x === "number" && typeof y === "number") {
      if (x !== y) return x - y;
      continue;
    }
    const left = String(x);
    const right = String(y);
    if (left !== right) return left < right ? -1 : 1;
  }
  return 0;
}

/**
 * This function gives the canonical text of a table file: a JSON list with the rows in the order of the key. The fields of a
 * row have the order of the spec: the fields of `required`, then the fields of `optional`. A field that the spec does not have comes
 * last. The indent is two spaces, and a newline ends the text. A file in this form gives small diffs in git.
 */
export function tableText(spec: TableSpec, rows: readonly object[]): string {
  // JSON.stringify puts a name such as "1" first in each object, so the order of such names is the same in each row too
  const fields = Object.keys({ ...spec.required, ...spec.optional });
  const ordered = (row: Row): Row => Object.fromEntries([...fields.filter((field) => Object.hasOwn(row, field)), ...Object.keys(row)].map((field) => [field, row[field]]));
  return `${JSON.stringify(
    [...rows].sort((a, b) => compareRows(spec, a, b)).map((row) => ordered(row as Row)),
    null,
    2,
  )}\n`;
}

const name = (text: string): string => `"${text.replaceAll('"', '""')}"`;
const literal = (text: string): string => `'${text.replaceAll("'", "''")}'`;

/** This function gives the condition of a column that agrees with `valueProblem`. */
function condition(column: string, kind: TableFieldKind): string {
  if (typeof kind !== "string") return kind.length === 0 ? "0" : `${column} IN (${kind.map(literal).join(", ")})`;
  const digits = "[0-9]";
  const day = `${digits.repeat(4)}-${digits.repeat(2)}-${digits.repeat(2)}`;
  switch (kind) {
    case "text":
      return `trim(${column}, char(${SPACES.join(", ")})) <> ''`;
    case "value":
      return `${column} <> ''`;
    case "url":
      return `${column} GLOB 'https://*'`;
    case "day":
      return `${column} GLOB '${day}' AND date(${column}) IS ${column}`;
    case "time": {
      const seconds = `substr(${column}, 1, 19)`;
      const clock = [digits.repeat(2), digits.repeat(2), digits.repeat(2)].join(":");
      const fraction = `substr(${column}, 21, length(${column}) - 21)`;
      // The SQLite of Node 22 keeps the hour 24 in strftime, so the condition also reads the hour
      return (
        `${seconds} GLOB '${day}T${clock}' AND substr(${column}, 12, 2) < '24' AND strftime('%Y-%m-%dT%H:%M:%S', ${seconds}) IS ${seconds} AND ` +
        `instr(${column}, char(0)) = 0 AND (substr(${column}, 20) = 'Z' OR (${column} GLOB '*Z' AND substr(${column}, 20, 1) = '.' AND ${fraction} <> '' AND ${fraction} NOT GLOB '*[^0-9]*'))`
      );
    }
    case "count":
      return `${column} BETWEEN 0 AND ${String(Number.MAX_SAFE_INTEGER)}`;
    case "order":
      return `${column} BETWEEN 1 AND ${String(Number.MAX_SAFE_INTEGER)}`;
  }
}

/**
 * This function gives the SQL text that makes the tables, with one `STRICT` table for each spec. The checks, the keys and
 * the references agree with `tableProblems`. SQLite checks a reference only at the end of the transaction, and only with
 * `PRAGMA foreign_keys = ON`. Thus the rows can go in with any order of the tables.
 *
 * One rule differs: a `STRICT` column changes a value of a different type when it loses nothing. A column of texts takes a
 * number as its text, and a column of integers takes `"1"` as 1. `tableProblems` refuses both.
 */
export function tableSql(specs: TableSpecs): string {
  refuseBadSpecs(specs);
  return Object.entries(specs)
    .map(([table, spec]) => {
      const column = ([field, kind]: readonly [string, TableFieldKind], required: boolean): string => {
        const type = isInteger(kind) ? "INTEGER" : "TEXT";
        const to = spec.references !== undefined && Object.hasOwn(spec.references, field) ? spec.references[field] : undefined;
        const reference = to === undefined ? "" : ` REFERENCES ${name(to.table)} (${name(to.field)}) DEFERRABLE INITIALLY DEFERRED`;
        const unique = (spec.unique ?? []).includes(field) ? " UNIQUE" : "";
        return `  ${name(field)} ${type}${required ? " NOT NULL" : ""}${unique} CHECK (${condition(name(field), kind)})${reference}`;
      };
      const lines = [
        ...Object.entries(spec.required).map((entry) => column(entry, true)),
        ...Object.entries(spec.optional ?? {}).map((entry) => column(entry, false)),
        `  PRIMARY KEY (${spec.key.map(name).join(", ")})`,
      ];
      return `CREATE TABLE ${name(table)} (\n${lines.join(",\n")}\n) STRICT, WITHOUT ROWID;\n`;
    })
    .join("");
}
