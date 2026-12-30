---
"@dancrumb/cant-shared": minor
"@dancrumb/cant-compiler": minor
"@dancrumb/cant-interpreter": minor
"@dancrumb/cant": minor
---

An action can leave an error to its caller by listing it in `raises` (ADR 0023). Using an unchecked result, or making a call on its own line, ends the action with an error it lists. This changes which programs are valid:

- `passes` is gone. List every error an action can give in `raises`, which now also takes `@all`.
- Using a result whose errors aren't listed, checked for or ignored is a compile-time error. Before, it compiled, and panicked if the result held an error.
- `return` can give an unchecked result, when its errors are listed or ignored.
- `ignore` lets a result be used without checking it, and the program panics if the result holds an error. It covers every result used inside its operand.

The interpreter keeps an ignored result's error, rather than turning it into `NOTHING`, and runs deferred errors. The compiled program format is now 2, so programs built with an earlier version need building again.
