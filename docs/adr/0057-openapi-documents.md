# 0057. OpenAPI documents

- **Status:** Accepted
- **Date:** 2027-01-01

## Context

A program's `HttpRequest` triggers say almost everything about its HTTP API: each endpoint's method and path, what its body must hold, what it replies, and the status of each error ([ADR 0053](0053-http-requests.md)). But the people who call the API can't read any of that without reading Cant. Most tools for HTTP APIs, such as documentation sites, client generators and mock servers, read an [OpenAPI](https://spec.openapis.org/oas/) document instead. Writing one by hand repeats what the triggers say, and it goes out of date.

Some of what a document needs isn't in a trigger, or in the compiled program ([ADR 0039](0039-compiled-programs.md)):

- OpenAPI requires a title and a version, and a program has neither.
- The interpreter makes some replies itself, such as the 400 for a body that doesn't fit. No trigger mentions them.
- The compiled program holds a reply's `body` as code, without its type.

A command that generates a SQL schema is planned too. This record chooses a command that it can share, but decides nothing else about it.

## Decision

`cant generate openapi` writes an OpenAPI 3.1 document that describes a program's `HttpRequest` triggers. It needs no new syntax.

### The command

```sh
cant generate openapi todo.cant                       # writes the document to standard output
cant generate openapi todo.cant -o openapi.json       # writes it to a file
cant generate openapi todo.compiled.json              # from a compiled program
cant generate openapi todo.cant --title "To-do API" --api-version 1.2.0
```

- **Input.** One program, as either an entry module or a compiled program, as `cant run` takes. An entry module is compiled first, and nothing else is written. The program isn't run, so no secret is read and no data store is opened.
- **Output.** Standard output, or the file that `-o, --output` names. Anything else the command says goes to standard error, so the output can be piped.
- **JSON only.** YAML 1.2 can hold any JSON document, so most tools that take a YAML document take this one. YAML output would need a new dependency, and adds nothing to the document.
- **The same every time.** The same program and options always give the same text, indented by two spaces. Paths are in the order of the triggers, and components are in alphabetical order. So the file can be committed, and a change to the API shows in its diff.
- **Problems.** If the program has compile-time errors, they are reported as `cant check` does, and the command exits with 1. It exits with 2 if the input can't be read. A compiled program in another `format` is refused. So is a program with no `HttpRequest` trigger, since it is probably the wrong file. In all of these, a file that `-o` names is left as it was. This differs from `cant build`, because a generated document is often committed.

#### Other generators

`generate` is a group, with one subcommand for each thing that can be generated from a program. A SQL schema would be `cant generate sql`. Every subcommand shares the rules above for its input, its output, `-o` and its exit codes. Its other options are its own, as `--title` is here. What `cant generate sql` writes, and its options, are for its own record.

### The version of OpenAPI

Documents are OpenAPI **3.1**, and say `"openapi": "3.1.0"`.

As of January 2027, the newest version is 3.2.1, and the newest 3.1 is 3.1.2. There is no version 4.

| Version | For | Against |
| --- | --- | --- |
| 3.0 | Read by the most tools | Its schemas aren't standard JSON Schema. They have no `const`, which the replies below need |
| **3.1** | Uses JSON Schema 2020-12, and is widely read | Some older tools can't read it |
| 3.2 | The newest | Many tools can't read it yet. What it adds, such as the `QUERY` method and streamed replies, isn't in Cant |

[A review in October 2026](https://apievangelist.com/2026/10/09/a-year-after-openapi-3-2-most-api-tooling-cannot-read-it/) found that, of 95 tools, 91 read 3.0, 76 read 3.1, and 36 read 3.2.

The 3.1 patch releases don't add features, and the specification says that tools shouldn't consider the patch version. `3.1.0` is the safest to write, since a tool that wrongly compares the whole version is most likely to know it.

### What a document promises

Where OpenAPI can say exactly what the interpreter does, the document does too. Otherwise:

- **A request** that fits the document isn't refused for its shape, apart from the cases in [What OpenAPI can't say](#what-openapi-cant-say). The interpreter may accept more than the document says.
- **A reply** always fits the document. The document may allow more than the interpreter sends.

This covers every reply that Cant makes for an endpoint. It doesn't cover those that a proxy makes, or that Node.js makes to a request that isn't valid HTTP.

### Endpoints

Each `HttpRequest` trigger becomes one operation.

- **Paths** are written as in the `endpoint`, with anything that has to be percent-encoded still encoded, and a trailing slash is kept.
- **The same path with different names.** Cant allows `GET /todos/{id}` beside `DELETE /todos/{todo}`. OpenAPI treats them as one path, which can only have one set of names, so the first trigger's are used for both. A parameter's name is never sent, so clients aren't affected.
- **`operationId`** is the action's name, such as `CreateTodo`. It must be unique, and two triggers can run the same action, or actions with the same name from different modules. The first trigger then keeps the name, and the others add their method and path, as in `ListTodos_GET_archive`. So adding a trigger after the others doesn't rename a generated client's methods.
- **`HEAD`** isn't listed, although the interpreter answers it wherever it answers `GET`. It would double the number of operations and say nothing new.

### Requests

| In Cant | In the document |
| --- | --- |
| `{id}` in a path | A required path parameter: a string with at least one character |
| `{id}`, given to an entity parameter | The same, described as `Todo's @id.` |
| `@request.query.status`, anywhere in the trigger | An optional query parameter, which is a string |
| `@request.query`, used whole | One query parameter that is an object of strings, with `style: form` and `explode: true`, which means any names |
| A path or query value given to an enum parameter, with or without an `orElse` | The enum's schema |
| `@request.body`, or a field of it | A required `application/json` body |

- **Query parameters are never required,** since a trigger can only read one as an optional. If one has no value, and its action needs one, the trigger has to give a fallback.
- **The body** is an object with the fields that the arguments use. A field is required unless every argument that uses it can do without it. If an argument takes the whole body, the schema is its model's. If there are both, or several models, they are joined with `allOf`.
- **Other members** are ignored, so the schema doesn't forbid them.
- **`null`** is accepted for an optional field, and means the same as leaving it out. The document doesn't say so, because every optional field in a generated client would then allow `null`.
- **Defaults.** Where the value that a client can leave out is given straight to a parameter with a default, or is a model's field with one, the schema has a `default`. It is left out if it isn't a constant, or if two arguments have different defaults for the same value.

### Types

| Type | Schema |
| --- | --- |
| `TEXT` | `string` |
| `NUMBER` | `number` |
| `BOOLEAN` | `boolean` |
| `DATE_TIME` | `string`, with `format: date-time` and a `pattern`, since Cant reads at most three decimal places of a second |
| `DURATION` | `string`, with a `pattern`. There is no `format: duration`, because it allows weeks, months and years, which Cant doesn't, and doesn't allow fractions of a second. In a reply, the pattern allows a `-` at the start, since a duration can be negative |
| An enum | Its value type, with its values in `enum`. Its members' names aren't sent, so they aren't in the document |
| `[T]`, `SET(T)` | `array` |
| `{T}` | `object`, with `T` as `additionalProperties` |
| `PAGE(Todo)` | `object`, with `items`, `total`, `offset` and `size`, all required |
| A model | `object`, with its fields |
| An entity | `object`, with a required `@id` and its exposed fields, by their exposed names. Hidden fields and navigation fields are left out, as they are from a reply |
| `UNKNOWN` | `{}`, which allows anything |
| `readonly T` | The same as `T` |

- **Optional fields** aren't in `required`, and never allow `null` in a reply, since the interpreter leaves out a field that is empty.
- **Fields with defaults** can be left out of a request, but are always in a reply.
- **Empty slots.** Deleting an array's element leaves an empty slot ([ADR 0021](0021-collections.md)), which a reply used to send as `null`. This record changed that part of [ADR 0053](0053-http-requests.md#the-reply): a reply skips empty slots, as `for` and converting to text do. So `["a", "b", "c"]` without its second element is sent as `["a","c"]`, and an array with only empty slots is sent as `[]`. An item in a reply is then never `null`, and the document doesn't need to allow it.

#### Components

Every named enum, model and entity that an endpoint uses is a schema in `components`, and so is each page and each error in a reply. Everything else, such as an inline enum or a trigger's `body`, is written where it is used.

- **Names** are as declared, such as `Todo`. A page is named after its entity, such as `TodoPage`.
- **Requests and replies can differ.** A model with a default, or a `DURATION`, has one schema for requests and another for replies. If the document needs both, the one for requests has `Input` added to its name, as in `AddressInput`. This goes for any model that holds such a model too.
- **Clashes.** If two modules declare the same name, both are written with their modules, as in `billing.Address` and `lib.crm.Address`. A name that clashes with one that Cant gives, such as `TodoPage` or `BadRequest`, is written with its module too.

### Replies

#### When the action succeeds

- **The status** is the trigger's `statusCode`, or its default of 200 or 204.
- **The schema** is that of `body`, if the trigger has one, or otherwise of what the action returns. A member of `body` whose value is optional isn't required.
- **No content.** If nothing is sent, as with a 204, or a `VOID` action with no `body`, the reply has no `content`.
- **Headers** in `responseHeaders` are listed as required strings. Those that the interpreter or Node.js sets, such as `Content-Length`, aren't listed.

#### When it doesn't

Each error in `errors` is a reply with its status, holding `error`, whose only value is the error's name, and `data`, if the error has any. The interpreter's own replies are added to the operations that can give them:

| Status | `error` | Listed when |
| --- | --- | --- |
| 400 | `BadRequest`, with `problems` | The path has a parameter, the trigger uses the body, or a path or query value is given to an enum parameter |
| 401 | `Unauthorized` | There is an `auth` block |
| 404 | `NotFound` | The path names an entity, or the action's return type is marked `?` |
| 413 | `ContentTooLarge` | The trigger uses the body |
| 415 | `UnsupportedMediaType` | The trigger uses the body |
| 500 | `InternalError` | Always |
| 503 | `ServiceUnavailable` | Always, since a program that is stopping replies with it |

- **The same status twice.** If several replies share a status, its schema is an `anyOf` of them. Each has a different `error`, so a client can tell them apart. Replies that are the same are listed once, such as the interpreter's `NotFound` and `Errors::NotFound`.
- **Unlisted errors.** An error that an action can give, but that isn't in `errors`, is a 500 to a client, so the document doesn't name it.
- **The 404 and 405 for a request that no trigger answers** belong to no operation, so they aren't in the document.
- **Descriptions.** OpenAPI requires one for each reply, so it is the status's usual name, such as `Created`.

These rules repeat what the interpreter does, so the two could drift apart. Tests prevent that: they send requests to programs' servers, including `examples/todo`, and check each reply against the program's document.

### Information about the API

| In the document | Comes from |
| --- | --- |
| `info.title` | `--title`, or the entry module's file name without `.cant`, such as `todo` |
| `info.version` | `--api-version`, or `0.0.0` |
| `operationId` | The action's name |

- **The version** is the API's, not Cant's or OpenAPI's, which is why the option isn't called `--version`.
- **Not in `cant.json`.** The title and version could go there, but a compiled program doesn't include its manifest, so the command couldn't always find them.
- **No descriptions or summaries.** A comment before a trigger or an action isn't copied, because people write comments for those who work on the program, and wouldn't expect them to be published.
- **No `servers`.** The program doesn't know the address it will be reached at. OpenAPI takes this to mean the address that the document came from.
- **No `security`.** Authentication isn't settled ([ADR 0053](0053-http-requests.md#authentication)), so there is no way for a client to sign in that the document could describe. An `auth` block only adds the 401.

### What OpenAPI can't say

Where OpenAPI can't express something, the document says less, by the rules in [What a document promises](#what-a-document-promises). The command still succeeds, and gives no warning, since the program has nothing to fix. These are the cases today:

- The largest body, 1 MiB, and that a compressed body is refused. The 413 and 415 are listed, but not what causes them.
- That a query parameter given twice has its first value.
- Which endpoint answers when a path matches two of them, such as `/{kind}/latest` and `/invoices/{id}`. OpenAPI only says that a path with no parameters comes first, and leaves the rest to tools.
- What a path or query value must be when the trigger builds an enum's value from it, as in `"${@request.path.size}-box"`. It is a string, and the 400 is listed.
- A `DATE_TIME` in a reply whose year is before 0 or after 9999, which `format: date-time` can't hold.
- That two different ways of writing the same `DATE_TIME` both match an enum's value. Only one is listed.

If a later version of Cant adds something that would make a document wrong rather than less exact, such as a reply that isn't JSON, the command must learn to describe it, or fail and say which trigger it can't describe. It never leaves an endpoint out silently.

### What the compiled program needs

`CompiledHttp` gains `bodyType`, the type of the reply's `body`, if the trigger has one. The compiler already works it out to check the reply. `COMPILED_FORMAT` becomes 8, so programs have to be built again.

The document is made from the compiled program alone, whichever input is given, so both give the same one. The generator is only used by the `cant` command, so it is part of that package ([ADR 0002](0002-share-language-code-in-cant-shared.md)).

### An example

For [`examples/todo`](../../examples/todo/todo.cant), `cant generate openapi todo.cant` describes five operations:

| Operation | Takes | Replies |
| --- | --- | --- |
| `CreateTodo`: `POST /todos` | A body with `title`, and optionally `notes` | 201 `Todo`, 400, 413, 415, 500, 503 |
| `ListTodos`: `GET /todos` | Optionally, `status` in the query | 200 `TodoPage`, 400, 500, 503 |
| `GetTodo`: `GET /todos/{id}` | `id` | 200 `Todo`, 400, 404, 500, 503 |
| `UpdateTodo`: `PATCH /todos/{id}` | `id`, and a body with any of `title`, `notes` and `status` | 200 `Todo`, 400, 404, 413, 415, 500, 503 |
| `DeleteTodo`: `DELETE /todos/{id}` | `id` | 204, 400, 404, 500, 503 |

This is the document, with only the first operation and some of the components:

```json
{
  "openapi": "3.1.0",
  "info": { "title": "todo", "version": "0.0.0" },
  "paths": {
    "/todos": {
      "post": {
        "operationId": "CreateTodo",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "properties": { "title": { "type": "string" }, "notes": { "type": "string" } },
                "required": [ "title" ]
              }
            }
          }
        },
        "responses": {
          "201": {
            "description": "Created",
            "headers": { "Location": { "required": true, "schema": { "type": "string" } } },
            "content": { "application/json": { "schema": { "$ref": "#/components/schemas/Todo" } } }
          },
          "400": {
            "description": "Bad Request",
            "content": {
              "application/json": {
                "schema": {
                  "anyOf": [
                    { "$ref": "#/components/schemas/BadRequest" },
                    { "$ref": "#/components/schemas/BlankTitle" }
                  ]
                }
              }
            }
          },
          "413": { "$ref": "#/components/responses/ContentTooLarge" },
          "415": { "$ref": "#/components/responses/UnsupportedMediaType" },
          "500": { "$ref": "#/components/responses/InternalError" },
          "503": { "$ref": "#/components/responses/ServiceUnavailable" }
        }
      }
    }
  },
  "components": {
    "schemas": {
      "BadRequest": {
        "type": "object",
        "properties": {
          "error": { "const": "BadRequest" },
          "problems": { "type": "array", "items": { "type": "string" } }
        },
        "required": [ "error", "problems" ]
      },
      "BlankTitle": {
        "type": "object",
        "properties": { "error": { "const": "BlankTitle" } },
        "required": [ "error" ]
      },
      "Status": { "type": "string", "enum": [ "open", "done" ] },
      "Todo": {
        "type": "object",
        "properties": {
          "@id": { "type": "string" },
          "title": { "type": "string" },
          "notes": { "type": "string" },
          "status": { "$ref": "#/components/schemas/Status" }
        },
        "required": [ "@id", "title", "status" ]
      }
    },
    "responses": {
      "ContentTooLarge": {
        "description": "Content Too Large",
        "content": { "application/json": { "schema": { "$ref": "#/components/schemas/ContentTooLarge" } } }
      }
    }
  }
}
```

- **The 400** has two causes: a body that doesn't fit, and the program's own `BlankTitle`.
- **`status`** has a default, so it is required in a `Todo`, which is only ever a reply. `notes` has none, so it isn't.
- **`TodoRecord`** isn't a component, since no endpoint takes or sends it. The entity's schema has its exposed fields.
- **`Errors::Duplicate`**, which `CreateTodo` can also give, isn't in `errors`, so it is part of the 500.

## Deferred

- **Descriptions,** which [ADR 0059](0059-construct-metadata.md) is to settle.
- **More about the API,** such as `servers`, a licence and contact details, and somewhere in the program to keep them.
- **Authentication,** once a record settles how a request is authenticated.
- **Tags,** which documentation sites use to group operations.
- **YAML output, and other versions of OpenAPI.**
- **Checking that a file is up to date,** as `cant fmt --check` does for formatting. Until then, `git diff --exit-code` after generating it does the same.
- **Serving the document** from the program itself, such as at `/openapi.json`.
- **Enum members' names,** which some client generators can use through extensions.

## Consequences

- An API's documentation, clients and mock servers can be generated from the program, with nothing written twice.
- The document is as private as the API is: it holds only what a client could be sent or asked for. That includes constant defaults, so a program shouldn't keep anything private in one.
- Renaming an action, a model or an entity changes names in the document, and so in generated clients, even if the requests and replies stay the same.
- A reply's arrays never hold `null`, so generated clients needn't handle it. The cost is that an element after an empty slot has a lower index in the reply than in the program.
- Every operation lists a 500 and a 503, which makes the document longer, though each is only a reference.
- Without descriptions, the document says what an endpoint takes and sends, but not what it is for.
- Some linters ask for more than OpenAPI requires, such as `servers`, `security` and a summary for each operation. The document doesn't pass those rules.
- Tools that only read OpenAPI 3.0 can't use the document.
- A change to how the interpreter replies has to change the generator too. The tests fail if it doesn't.
- `cant generate` gives later generators a place to go, at the cost of a longer command than `cant openapi`.
