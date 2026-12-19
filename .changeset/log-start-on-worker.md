---
"@mark1russell7/sqlite": patch
---

The worker of checkpoints can start the write-ahead log again. Thus the sync of the new header of the log is off the main thread.

- After a full copy of the log, the next write starts the log, and SQLite syncs the new header on the thread of that write. `round({ startLog: true })` does that write and its sync in the worker.
- The outcome `copied` then has the new value `logStart`: `started`, and the time `ms` of the write and its sync. The new types are `LogStart`, `CheckpointedFile` and `CheckpointRoundOptions`.
- The worker holds the write lock for the time of the sync. A write of the main thread in that time waits for the lock, so keep the writes until the promise resolves.
- `round()` with no option operates as before.

PATCH: a new option and new types, with no break, before 1.0.0.
