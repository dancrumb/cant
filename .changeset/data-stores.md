---
"@dancrumb/cant-shared": minor
"@dancrumb/cant-compiler": minor
"@dancrumb/cant-interpreter": minor
"@dancrumb/cant-lsp": minor
"@dancrumb/cant": minor
---

Programs can store entities, and find, change and remove them (ADRs 0050 and 0051):

- `dataStore Main from "./postgres.js"` declares somewhere to keep entities: a function that a JavaScript file exports, or a store that a module exports. Its `parameters` are given to the function, and can `reveal` a secret. An entity says which store holds it with `affinity Main`. No store is built in yet.
- `pageOf User where active == true orderBy name offset 40 size 20` gives a `PAGE(User)`, with the entities in `items` and how many match in `total`. `single User where email == email` gives one, or `NotFound`.
- `create`, `update` and `delete` store an entity, store its changes, and remove it. On a line of its own, each must have all of its errors listed in `raises` or ignored.
- Navigation fields can be read, and changed from either end, and relations' cardinalities are checked. `cant::Errors` has two new errors, `NotFound` and `Duplicate`.

Every data store is initialized before any trigger runs, and closed when the program ends. If any can't be initialized, the program doesn't start, and every problem is reported.

Also, the interpreter now runs `pass` and conversions of values to enums, and `Collections::add` and `remove` change the set they are given. Before, they left it unchanged.

Some programs need changes:

- `PAGE` is now reserved, so a program can't use it as a name.
- If one end of a relation has an `affinity`, the other must too. So must a program's subject and membership entities, if it has an `HttpRequest` trigger.
- An action that changes a relationship through another field, as in `task.owner.team := team`, must list or ignore `CardinalityViolation`, as one that does so through a name already had to.
- The compiled program format is now 4, so programs built with an earlier version need building again.
