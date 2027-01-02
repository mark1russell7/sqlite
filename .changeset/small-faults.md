---
"@mark1russell7/sqlite": minor
---

This version repairs the small faults of a review of the whole package.

**The change that needs a look.** `tableText` gives the fields of each row in the order of the schema. Before, the text followed the order of the fields in the row, so the same data gave two texts. A stored text of rows with a different order changes one time.

New, with no change for a caller that does not use them:

- `fileTelemetry()` of the entry `/otel` gives a check, a quarantine, a salvage, a recovery and a snapshot a span, a duration metric and a log record. The option is `telemetry`.
- `sqliteTrace({ durations: true })` adds the time of each statement and each transaction to `db.client.operation.duration`, also with no active span.
- The result of `prune` has `stop`: `limit` or `head`. A loop that waits for `complete` did not end when the event at the head was in the range.
- `checkDatabases` and `copyDatabases` have the option `busyTimeoutMs`. An unreadable file gives facts with a `problem`.
- A prune, a redaction, a restore and an erase add their time to `sqlite.operation.duration` (`OPERATION_DURATION`).
- The npm package has its changelog.

Some checks are stricter:

- `openDatabase` throws when SQLite cannot set WAL for a file and keeps a different journal mode. Before, the open passed with no sign. Give `wal: false` for a file system with no shared memory.
- `openDatabase` refuses a busy timeout above 2147483647 ms, which SQLite changed to 0. It also refuses `makeFolder` with a `file:` URI.
- `specProblems` refuses two names that differ only in case, names that start with `sqlite_`, and a reference between an integer and a text field.

Repairs:

- **Event log:** a read of rare types does not read the other events. A read-only log refuses an event before `accept`. The error of a broken log names the next step: `recover()` or a new open.
- **Names:** a table with a name that SQLite must quote, for example `order`, operates in each function.
- **Recovery:** a quarantine that fails in the middle moves its files back. A record with bad fields gives `no-read`. A data folder that moved keeps its recovery.
- **Checkpoints:** the worker takes each database of a folder, not only the names that end in `.sqlite`. It starts from a bundle with short names. A time above 2147483647 ms is an error, not a busy loop.
- **Background check:** the child process does not get `NODE_OPTIONS`, and its output is not the channel of the result.
- **Telemetry:** a metric also records when the SDK starts after the telemetry, and its exemplar has the trace. A failed `prepare` gets a span. A plain table name in quotes gives the same span name as the name with no quotes.
- **sql.js:** a read of an integer above 2^53 - 1 throws, as `node:sqlite` does. Before, the value was rounded.

MINOR: `tableText` can give a different text for the same rows, which is a breaking change before 1.0.0.
