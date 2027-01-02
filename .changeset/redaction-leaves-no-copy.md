---
"@mark1russell7/sqlite": patch
---

A redaction of an event and a `TRUNCATE` checkpoint with `busy: false` leave no copy of the old body in the database file. Before, a copy could stay in the free space of a page after an earlier move of the row or an earlier prune. Now an event log turns the pragma `secure_delete` on for its connection, and it stays on. The new function `eraseFreeSpace(db)`, also a member of the results of `openEventLog` and `openFoldSnapshot`, removes the old bytes from a file of an earlier version. The README tells that the snapshot of a fold needs a `clear` after each redaction. PATCH: a bug fix and a new function before 1.0.0.
