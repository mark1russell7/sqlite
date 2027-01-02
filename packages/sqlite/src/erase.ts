/**
 * The erase of the free space of a database file. SQLite leaves the bytes of old rows in the free space of its pages when
 * the pragma `secure_delete` is off. This module removes them.
 *
 * @packageDocumentation
 */
import { checkpoint, type Checkpointed } from "./checkpoint.ts";
import type { SqlConnection } from "./connection.ts";
import { isInTransaction } from "./probe.ts";
import { inOperationSpan } from "./trace.ts";

/**
 * This function removes each old byte from the free space of a database file. `VACUUM` writes the file again with only
 * its rows, and a `TRUNCATE` checkpoint then makes the WAL file empty. The rows and the positions of a log do not change.
 *
 * Use it after a redaction in a file that a connection wrote with `secure_delete` off. A file of version 0.10.11 or
 * earlier of this package is such a file. Use it also after the `clear` of a snapshot that held removed data.
 *
 * The work writes the whole file, and it needs free disk space of two times the size of the file. When the result has
 * `busy`, a different connection held the files, and the new pages can be only in the WAL file. Then old bytes can stay in
 * the database file and in the WAL file. Use the function again later, and do not copy the file before that.
 * The function throws in a transaction. It does not change a copy of the file, for example a backup.
 *
 * @param db - The connection.
 */
export function eraseFreeSpace(db: SqlConnection): Checkpointed {
  if (isInTransaction(db)) throw new Error("The erase of the free space cannot run in a transaction. Run it after the transaction.");
  return inOperationSpan(db, { operation: "erase", collection: "" }, (span) => {
    db.exec("VACUUM");
    const result = checkpoint(db, "TRUNCATE");
    span.set({ "sqlite.erase.busy": result.busy });
    return result;
  });
}
