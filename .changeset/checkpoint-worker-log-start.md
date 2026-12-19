---
"@mark1russell7/sqlite": patch
---

The worker of checkpoints starts the log again on its own connection after a full copy. Thus the next write of the main thread does not hold the event loop for the sync of the new header of the log.

- `CheckpointWorker.startLog()` does a passive checkpoint on the connection of the worker. When the copy is full, it does one small write that starts the log again. It gives the outcome of each file: `started`, `held`, `busy`, `pending` or `fault`.
- The worker does not wait for a lock. A lock of a different connection gives `busy`, and the worker does not write.
- The option `telemetry` of `startCheckpointWorker` and the function `checkpointTelemetry` of the entry `/otel` give each `round` and each `startLog` a span, the duration metric `sqlite.checkpoint.request.duration` and a log record.

PATCH: a new feature before 1.0.0. The interface `CheckpointWorker` has the new member `startLog`, and the old members stay the same.
