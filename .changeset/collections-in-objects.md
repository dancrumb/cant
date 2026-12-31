---
"@dancrumb/cant-interpreter": minor
"@dancrumb/cant": minor
---

Objects can hold arrays, sets, maps and entities when a program runs. Before, a program that put one in an object's field stopped with a panic.

- A secret whose type is a model, and a stored entity's fields, can hold them too, at any depth.
- As text, an object writes a collection in one of its fields as `collection` (ADR 0011).
