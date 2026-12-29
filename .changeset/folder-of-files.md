---
"@mark1russell7/sqlite": patch
---

The new function `copyFolder(from, to)` copies each file at the top of a folder while a service writes to its databases.
It copies a database with `snapshot` and each other file byte for byte. It checks each copy, and gives one record for each file.
One file with a problem makes the result not `ok`, and a bad copy does not get the name of its file.
`folderTelemetry` gives each such file a span and a duration.

Correction: `databaseFacts` reads the integrity and all the counts of rows in one read transaction.
Before, the counts of two tables came from two states when a program wrote to the database during the check.

PATCH: a new feature and a bug fix before 1.0.0.
