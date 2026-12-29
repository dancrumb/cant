---
"@dancrumb/cant-interpreter": minor
"@dancrumb/cant": minor
---

Run `while`, `break` and `continue` (ADR 0007). The interpreter checks a loop's condition before each pass. `break` ends the innermost loop, `continue` moves on to its next pass, and a `return` inside a loop ends the action.
