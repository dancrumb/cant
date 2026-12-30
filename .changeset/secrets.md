---
"@dancrumb/cant-shared": minor
"@dancrumb/cant-compiler": minor
"@dancrumb/cant-interpreter": minor
"@dancrumb/cant-lsp": minor
"@dancrumb/cant": minor
---

Programs can use secrets, such as API keys, without holding them in their source (ADR 0049):

- `secretsStore Vault from "./vault.js"` declares where secrets come from: a JavaScript file, or a store that a module exports. The new `cant::Secrets` module exports `Environment`, which reads environment variables.
- `secret KEY from Vault` declares a secret, which is `TEXT` unless it has another type, as in `secret LOGIN: DbLogin from Vault`. If the type is a model, the store holds it as JSON.
- `SECRET(T)` is the type of a secret, and `SECRET` alone means `SECRET(TEXT)`. The compiler rejects writing one as text, comparing it, or putting it in an object or a collection. `reveal` gives the value it holds.

Every secret is read before any trigger runs. If any can't be, the program doesn't start, and every problem is reported.

`SECRET` and `reveal` are now reserved, so a program can't use them as names. The compiled program format is now 3, so programs built with an earlier version need building again.
