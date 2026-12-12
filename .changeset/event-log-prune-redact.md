---
"@mark1russell7/sqlite": minor
---

The event log has a prune and a redaction.

- `prune({ through, types, limit })` removes the events with a time at or before `through`, in one transaction. It does not remove the event at the head. Thus the head does not go down, and the log gives no position two times.
- The log keeps a record of each prune. `prunes()` gives the records, and `lowWater(type)` gives the low-water time of a type.
- An append of a new event at or before the low-water time of its type gives the result `pruned`. Thus a late copy of a removed event does not come back.
- `redact(id, { reason })` replaces the body of one event with a stub. The event keeps its id, its type, its time and its position. The old body gets zeros in the file.
- A read, `get`, `count` and `counts` do not give a redacted event. An append of a redacted id gives the result `redacted`. `redactions()` gives each redaction.
- With `sqliteTrace`, each prune and each redaction gets an INTERNAL span and a log record through `@mark1russell7/otel-ts/log`. The option `loggerProvider` sets the provider of the records.
- `salvageEventLog` does not copy a redacted event. The result has the count `redacted`.

MINOR: before 1.0.0, a breaking change raises MINOR. The type `Appended` has two new kinds, and the interface `EventLog` has new methods. The log writes the schema version 6, so an older version of the package does not open a new file. The entry `/otel` has the new optional peer `@mark1russell7/otel-ts`.
