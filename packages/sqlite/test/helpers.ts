/** The helpers that more than one test file uses. */

/** This function closes a connection. A connection that the test closed stays closed, with no error. */
export function closeQuietly(db: { close(): void }): void {
  try {
    db.close();
  } catch {
    // The test closed the connection
  }
}
