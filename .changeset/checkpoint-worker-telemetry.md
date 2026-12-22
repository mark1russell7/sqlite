---
"@mark1russell7/sqlite": patch
---

The telemetry of the worker of checkpoints is complete for each request.

- `checkpointTelemetry` gives each `pause()` a span, the duration metric and a log record, as it does for `round()` and `startLog()`. The type `CheckpointRequestKind` has the new kind `pause`.
- Each file of a `round` or a `startLog` gets a child span with the times of the worker thread, for example `checkpoint round file`.
- A fault of a file now makes the request fail. The span and the log record have the level ERROR, and `error.type` is the kind of the fault. Before, the record had the level WARN and no kind.
- An outcome has the new optional fields `at`, the start of its work, and `errcode`, the result code of SQLite for a fault.

PATCH before 1.0.0: a new feature. The requests, the replies and the old fields stay the same.
