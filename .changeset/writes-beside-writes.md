---
"@mark1russell7/sqlite": patch
---

Three writes do not damage other data now. First, `writeInChunks` of a fold snapshot rejects when a different object, connection or process changes the snapshot in the write. Before, it gave success and left a snapshot that no read could open. Second, `migrate` accepts the step `{ foreignKeys: "off", run }` for the rebuild of a table that other tables refer to. A plain step deletes the rows of the child tables through `ON DELETE CASCADE`. Third, `ensureProjection` throws before a rebuild that changes rows out of the part. This occurs when a table refers to the part with `CASCADE`, `SET NULL` or `SET DEFAULT`. PATCH: bug fixes and a new form of a step before 1.0.0.
