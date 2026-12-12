---
"@mark1russell7/sqlite": patch
---

The worker of checkpoints has a pause and a round on request. Thus a step of the caller that must not share the disk with a copy and its sync has no checkpoint in its time.

- `pause()` stops the rounds of the timer. Its promise resolves when no round runs. Each pause needs one `resume()`.
- `round()` does one round on request, also in a pause. It gives the outcome of each file with a WAL file: `copied` with the counts of the log, or `fault` with its message. The new type `CheckpointOutcome` is this outcome.
- `checkpointRound` gives the outcomes of its round too.
- After the stop or the end of the worker, `pause` and `round` reject.

PATCH: new members and a new export, with no break, before 1.0.0.
