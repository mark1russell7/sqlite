---
"@mark1russell7/sqlite": patch
---

A read of an event log takes pages of 500 rows. On Node.js 22.13, a garbage collection during a read no longer stops the read with `ERR_INVALID_STATE`.

- `entries()` and `read()` read with `all()`, not with `iterate()`. On Node.js 22.13, a garbage collection during an `iterate()` can finalize the statement of the iterator.
- The position, the types and the limit of a read stay the same.

PATCH: a backward-compatible bug fix.
