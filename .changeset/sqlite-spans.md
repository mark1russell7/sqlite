---
"@mark1russell7/sqlite": patch
---

The option `trace` of `openDatabase` gives a span to each statement and each transaction. The new entry `@mark1russell7/sqlite/otel` gives `sqliteTrace`, which makes CLIENT spans on OpenTelemetry with the database attributes. No attribute holds the SQL text or a bound value. A fault of SQLite sets the status ERROR with its kind. `traceConnection` and `statementFacts` are new exports. The package has the new optional peer `@opentelemetry/api`.
