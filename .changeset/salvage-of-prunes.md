---
"@mark1russell7/sqlite": patch
---

A salvage keeps the prunes and the redactions of a broken log.

- `salvageEventLog` gives the new log the low-water times, the prune records and the stub of each redacted event. `openCheckedEventLog` uses it for its recovery.
- After the salvage, an append of a removed event gives `pruned`, and an append of a redacted event gives `redacted`. Before, such an event came back.
- The result has three new counts: `refused`, `prunes` and `lowWaters`.
- With `sqliteTrace`, the restore gives one span `restore events` and one log record.

PATCH before 1.0.0: a fix, and new fields of a result.
