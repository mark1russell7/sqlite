---
"@mark1russell7/sqlite": patch
---

The salvage of a broken log tells each loss. It reads the table one time in order, and compares the positions with an index of the log. Before, a wrong bit in a page could hide events with `lost: 0` and no problem. The new field `lostUncertain` is `true` when the count is not certain. The salvage now ends for each wrong row number, and a hole of 10 million positions costs no time.

- `snapshot`, `copyDatabases` and `copyFolder` refuse a target with an old WAL file or journal. SQLite plays such a file into the new copy.
- `databaseNames`, `checkDatabases`, `copyDatabases` and `copyFolder` keep the file locks of a connection of the same process.
- The checkpoint worker keeps a WAL file that has no database file. It lets the process end when no request waits.
- The README shows `snapshot` for the copy of an open database.

PATCH: bug fixes and a new optional field of a result before 1.0.0.
