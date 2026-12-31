---
"@dancrumb/cant-compiler": minor
"@dancrumb/cant-interpreter": minor
"@dancrumb/cant-lsp": minor
"@dancrumb/cant": minor
---

A collection that something else holds can no longer be used as one of a wider type, such as a `[TEXT]` as a `[UNKNOWN]`, or a list of enum values as a `[TEXT]`, since a value that doesn't fit could be put in it (ADR 0055). Take it as `readonly`, write it in place, or give a copy, made with `Collections::copy`. The same goes for a named object given as a model with a wider field. Narrowing with `instanceOf` to a collection type now gives a `readonly` one. An enum value is now an instance of its value type when the program runs, and a value of an enum's value type is an instance of the enum if it is one of its values.
