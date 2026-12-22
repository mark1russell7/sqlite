---
"@mark1russell7/sqlite": patch
---

The trace of a statement asks for the active context one time, not two times, and gives it to the span as its parent.
