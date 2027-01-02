/** The names of SQL objects: the quotes and the check of a name, and the drop of each object of a file. */
import type { SqlConnection } from "./connection.ts";

/** This function gives a name in double quotes for SQL. */
export function quoted(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** This function tells if a name has only letters, digits and underscores, and does not start with a digit or `sqlite_`. */
export function isPlainName(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !name.toLowerCase().startsWith("sqlite_");
}

/** This function throws when a name is not a plain SQL name, or when it starts with `sqlite_`. */
export function checkName(what: string, name: string): void {
  if (isPlainName(name)) return;
  throw new RangeError(`${what} must be a name of letters, digits and underscores that does not start with sqlite_, not ${JSON.stringify(name)}.`);
}

/** This function gives the names of the objects of the main schema that have one of the types of `pragma_table_list`, in alphabetical order. */
export function objectNames(db: SqlConnection, types: string): string[] {
  const sql = `SELECT name FROM pragma_table_list WHERE schema = 'main' AND type IN (${types}) AND substr(name, 1, 7) <> 'sqlite_' ORDER BY name`;
  return (db.prepare(sql).all() as { name: string }[]).map((row) => row.name);
}

/**
 * This function removes each view and each table of the file, and gives their names. A view can name a table, so the views
 * go first. A virtual table goes before its shadow tables, and its drop also removes them.
 */
export function dropAll(db: SqlConnection): string[] {
  const names: string[] = [];
  for (const [what, types] of [["VIEW", "'view'"], ["TABLE", "'virtual'"], ["TABLE", "'table', 'shadow'"]] as const) {
    for (const name of objectNames(db, types)) {
      db.exec(`DROP ${what} IF EXISTS ${quoted(name)}`);
      names.push(name);
    }
  }
  return names;
}
