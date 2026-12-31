---
"@dancrumb/cant-shared": minor
"@dancrumb/cant-compiler": minor
"@dancrumb/cant-interpreter": minor
"@dancrumb/cant-lsp": minor
"@dancrumb/cant": minor
---

`cant run` can now change an object's fields, as in `team.name := "Core"` and `delete team.lead` (ADR 0027). An object written without a model, then given for one, is now the same object, so the caller sees the changes, and objects in a named list are given their model and defaults too. A named object given for a map now runs, and is a copy. `delete team["name"]` on a required field is now a compile-time error, and so is an assignment such as `team.scores[i] := 1` in an action that doesn't list `IndexBeforeStart`. The actions of `cant::Collections` now give back the same objects they were given, rather than copies.
