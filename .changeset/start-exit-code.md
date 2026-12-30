---
"@dancrumb/cant-compiler": minor
"@dancrumb/cant-interpreter": minor
"@dancrumb/cant": minor
---

Use the number a `Start` trigger's action returns as the program's exit code (ADR 0048). `cant run` exits with it, and the interpreter's `run` gives it. It must be a whole number from -128 to 255, or the program panics, and a negative one counts back from 256, so -1 is 255. An action that returns `VOID` gives 0, and one that returns any other type is a compile-time error. With several `Start` triggers, the exit code is the first that isn't 0.
