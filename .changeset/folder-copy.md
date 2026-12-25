---
"@mark1russell7/sqlite": patch
---

`copyDatabases` copies each database of a folder while programs write to it, and gives the facts of each copy: the size, the problem and the count of rows of each table. `checkDatabases` reads the same facts on a different computer. `databaseNames` and `databaseFacts` are their parts. The check also finds a cut last page, which `PRAGMA integrity_check` reads as good. `folderTelemetry` of the entry `/otel` gives the work spans, a duration metric and a log record. `snapshot` has the new option `mode`: the file of the copy has the mode before its first byte. The histograms of `folderTelemetry` and `checkpointTelemetry` ask for buckets in seconds. Before, each checkpoint request under 5 seconds was in one bucket. PATCH: before 1.0.0, a new feature with no change of the old behaviour.
