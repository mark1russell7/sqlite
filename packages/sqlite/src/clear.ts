/**
 * The clear of a database: each view and each table goes, for a cache that makes its tables again for a new schema.
 *
 * @packageDocumentation
 */
import type { SqlConnection } from "./connection.ts";
import { isInTransaction } from "./probe.ts";
import { dropAll } from "./sql-name.ts";
import { transaction } from "./transaction.ts";

/** The options of `clearDatabase`. */
export interface ClearOptions {
  /** This value makes the file small again after the drop (`VACUUM`). The default is true. */
  readonly vacuum?: boolean | undefined;
}

/**
 * This function drops each view and each table of the database, and sets `user_version` to 0. The indexes and the
 * triggers go with their tables and views. The tables of SQLite itself (`sqlite_*`) stay. Then `migrate` makes each
 * step again.
 *
 * Foreign keys are off during the drop, so the order of the tables has no effect. The function sets the earlier value
 * again at the end. The drop is one transaction. SQLite refuses a change of the pragma `foreign_keys` and `VACUUM` in a
 * transaction, so the function throws there.
 *
 * @param db - The connection.
 * @param options - The vacuum after the drop.
 * @returns The names of the dropped views and tables, in the order of the drop.
 */
export function clearDatabase(db: SqlConnection, options: ClearOptions = {}): string[] {
  if (isInTransaction(db)) throw new Error("The clear of a database cannot run in a transaction. Run it after the transaction.");
  const row = db.prepare("PRAGMA foreign_keys").get() as { foreign_keys?: unknown } | undefined;
  const foreignKeys = Number(row?.foreign_keys ?? 0) !== 0;
  let names: string[] = [];
  if (foreignKeys) db.exec("PRAGMA foreign_keys = OFF");
  try {
    transaction(db, () => {
      names = dropAll(db);
      db.exec("PRAGMA user_version = 0");
    });
  } finally {
    if (foreignKeys) db.exec("PRAGMA foreign_keys = ON");
  }
  if (options.vacuum ?? true) db.exec("VACUUM");
  return names;
}
