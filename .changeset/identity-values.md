---
"@dancrumb/cant-compiler": minor
"@dancrumb/cant": minor
---

An entity's `identity` can no longer name a field that can be empty, which is an optional field with no default (ADR 0010). Remove the `?` from the field, give it a default, or leave it out of the `identity`.
