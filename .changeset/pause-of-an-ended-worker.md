---
"@mark1russell7/sqlite": patch
---

`CheckpointWorker.pause()` rejects after a `stop` or the end of the worker, also when an earlier pause is open. Before, a second caller got the resolved promise of the first pause, and it did not know that the worker was gone.

PATCH: a bug fix. The documentation already told that the promise rejects when the worker ended.
