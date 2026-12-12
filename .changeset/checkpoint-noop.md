---
"@mark1russell7/sqlite": patch
---

The checkpoint has the new mode `NOOP`. It copies no page, and it only reads the counts of the log. Thus `log - checkpointed` is the count of pages that wait for a copy. A writer uses it to wait while the checkpoint worker catches up.

- `NOOP` needs SQLite 3.51.0 or newer. An older SQLite does a `PASSIVE` checkpoint for a mode that it does not know, so `checkpoint(db, "NOOP")` throws there.
- The new function `hasNoopCheckpoint(db)` tells if the SQLite of a connection has the mode. The new constant `NOOP_CHECKPOINT_SQLITE` is its first version.

PATCH: a new mode and new exports, with no break, before 1.0.0.
