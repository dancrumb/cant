---
"@dancrumb/cant-shared": minor
"@dancrumb/cant-compiler": minor
"@dancrumb/cant-interpreter": minor
"@dancrumb/cant-lsp": minor
"@dancrumb/cant": minor
---

Constants can hold arrays, maps and sets, and values can be `readonly` (ADR 0054). `readonly` before a type, as in `regions: readonly [TEXT]`, means that nothing can be changed through it, including what is inside. A constant that holds a collection or an object is always `readonly`, and every use of it gives the same one, so `regions == regions` is `true`. The new `Collections::copy` gives a copy that can be changed, and the standard library's actions that only read a collection take a `readonly` one. A base value in a constant, a test case's `subject` or its `secrets` is converted to the enum that is expected, and one that isn't a member is a compile-time error. Some programs need a change: an action that is given a constant object must take it as `readonly`, or be given a copy. The compiled program format is now 7.
