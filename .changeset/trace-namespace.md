---
"@mark1russell7/sqlite": minor
---

The trace of `sqliteTrace` has the option `namespace`. Each statement span and each transaction span then has the attribute `db.namespace` with this name. The default is no attribute. An empty name gives a `RangeError`.

- With no SDK of OpenTelemetry at the `prepare` of a statement, the statement keeps the methods of the driver. A run of it then has no cost of the trace. A statement that you prepare before the SDK starts does not get a span at any time. Register the SDK before you open the database.
- `SqlTrace` has the optional function `live`. The connection uses it one time at each `prepare`.
- A traced statement makes no closure, and the check of the parent span stops at the root context.
- The workflow `trace-cost.yml` holds the cost in CI: with no SDK, the trace adds under 2 % to a prepared read. It also gives the cost of a span with an SDK, as a report.

MINOR: before 1.0.0, a breaking change raises MINOR. A statement that you prepare before the SDK starts does not get a span any more. In 0.8.3, it got spans after the SDK started.
