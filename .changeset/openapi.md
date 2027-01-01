---
"@dancrumb/cant-shared": minor
"@dancrumb/cant-compiler": minor
"@dancrumb/cant-interpreter": minor
"@dancrumb/cant": minor
---

`cant generate openapi` writes an OpenAPI 3.1 document that describes a program's `HttpRequest` triggers (ADR 0057): each endpoint, what it takes, and every reply it can send, including the interpreter's own. It takes an entry module or a compiled program, and writes JSON to standard output or to the file that `-o` names. `--title` and `--api-version` set the API's name and version.

An array in an HTTP reply is now sent without its empty slots, which used to be `null`. Compiled programs hold the type of a reply's `body`, so `COMPILED_FORMAT` is 8, and programs have to be built again.
