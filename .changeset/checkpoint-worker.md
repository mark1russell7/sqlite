---
"@mark1russell7/sqlite": minor
---

This version adds the checkpoints of WAL files in a worker thread, and the control of the checkpoint of a snapshot file.

- The new function `startCheckpointWorker(options)` starts a worker thread. At each round, it does a passive checkpoint of each WAL file of the given files and folders, on its own connection.
- The worker gives a note when a WAL file stays large, when it catches up, for a slow checkpoint and for a new fault. Its stop does not wait for a checkpoint.
- The caller turns the automatic checkpoint of its own connections off. Thus no commit of the main thread does a checkpoint.
- A snapshot file of `openFoldSnapshot` has two new members: `checkpoint(mode)` and `setAutocheckpoint(pages)`, as a log file has.
- With the automatic checkpoint of a snapshot file off, a write in chunks does no checkpoint after each transaction. The option `checkpoint: true` keeps them.
- `FoldSnapshotFile` has new members. Code that makes its own object of the interface type also makes them. Thus the version is a MINOR change before 1.0.0.
