---
"@mark1russell7/sqlite": patch
---

The optional peer `@mark1russell7/otel-ts` accepts each version from 0.16.9 to 0.21. Before, it accepted only 0.16, so a program with a later otel-ts got an unmet peer. The entry `/otel` works with each of these versions, and no code changes. PATCH: a wider range of a peer breaks no program.
