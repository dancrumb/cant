---
"@dancrumb/cant-shared": minor
"@dancrumb/cant-compiler": minor
"@dancrumb/cant-interpreter": minor
"@dancrumb/cant": minor
---

`cant test` runs a program's test cases, and reports which passed (ADR 0052):

- With no arguments, it runs every `*.test.cant` file under the current directory. It also takes files, compiled programs and directories, and `--name` chooses test cases by name.
- Each test case has its own storage in memory, an empty `@stdin`, and its own `@now` and random numbers. What it writes is shown only if it fails. A program's data stores and secrets stores are never used.
- `TestCase` has a new parameter, `secrets`, which gives the secrets that the test case uses, as an object or a constant that holds one.

The interpreter now also runs `raise`, `assert`, and `@subject` with its predicates: `is`, `can` and roles.

Some programs behave differently:

- `@now` keeps the same value for the whole of a trigger's run, as documented. Before, it moved on.
- A `Start` trigger's `auth` rule is now applied. If it is false, the program panics rather than running the action.
- The compiled program format is now 5, so programs built with an earlier version need building again.
