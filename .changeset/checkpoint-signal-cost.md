---
"@mark1russell7/sqlite": patch
---

The README tells the cost of `checkpointTelemetry()`: with no SDK of OpenTelemetry, its three signals take less than 1 % of a round. A gate in CI holds this limit. The code of the package does not change.
