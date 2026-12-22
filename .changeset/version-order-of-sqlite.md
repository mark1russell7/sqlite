---
"@mark1russell7/sqlite": patch
---

The check of the SQLite version uses the shared version order.

- `hasNoopCheckpoint` compares the version with `compareIntdot` of `@mark1russell7/package-id`. The local parse of a version is not there now.
- A version text that is not whole numbers and dots, for example `4.x`, gives `false`. Thus `checkpoint` refuses the mode `NOOP` for it.
- The build copies the version order into the package, so the package still has no dependency at run time.

PATCH before 1.0.0: an internal change with no change of the API.
