---
"@dancrumb/cant-shared": minor
"@dancrumb/cant-compiler": minor
"@dancrumb/cant-interpreter": minor
"@dancrumb/cant-lsp": minor
"@dancrumb/cant": minor
---

Programs can answer HTTP requests (ADR 0053):

- A trigger on `HttpRequest` has an `endpoint`, such as `endpoint GET /todos/{id}`. Its arguments can use `@request.path`, `@request.query` and `@request.body`, and the action's parameters say what the body must hold. A request that doesn't fit gets a 400 that lists every problem.
- A parameter that is an entity can take a path parameter, as in `todo := @request.path.id`. The entity with that `@id` is loaded first, and the reply is 404 if there isn't one.
- The reply is what the action returns, as JSON. `statusCode`, `body` and `responseHeaders` change that, and `errors` gives a status to each error that clients should be told about. Any other error is a 500 that says nothing more.
- `cant run` listens on `http://127.0.0.1:3000` until it is stopped, or on another `--port` (or `PORT`) and `--host`.

Requests can't be authenticated yet, so `@subject` is always `@anonymous`. Don't serve a program to a network you don't trust.

Also, an action can now use an optional parameter that has no default and was left out. An empty optional passed to a parameter with a default now gives the default, where before the parameter held nothing.

The compiled program format is now 6, so programs built with an earlier version need building again.
