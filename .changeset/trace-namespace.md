---
"@mark1russell7/sqlite": patch
---

The trace of `sqliteTrace` has the option `namespace`. Each statement span and each transaction span then has the attribute `db.namespace` with this name. The default is no attribute. An empty name gives a `RangeError`.

- With no SDK of OpenTelemetry, a statement of a traced connection makes no closure. The check of the parent span stops at the root context.
- The workflow `trace-cost.yml` holds this cost in CI: the trace adds under 2 % to a prepared read.

PATCH: a new optional option, with no break, before 1.0.0.
