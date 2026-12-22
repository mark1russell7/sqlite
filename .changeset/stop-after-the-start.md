---
"@mark1russell7/sqlite": patch
---

A `stop()` of a worker of checkpoints directly after its start no longer stops the whole process on Node.js 22.13.

- The script of the worker loads `node:sqlite` with `process.getBuiltinModule`, not with an `await` at its top level. On Node.js 22.13, a `terminate()` at the end of such a module can give a fatal fault of V8 (`SIGTRAP`).
- The script of `checkIntegrityInBackground` has the same change, because an abort terminates its worker.

PATCH: a bug fix with no change of the API.
