# 0053. HTTP requests

- **Status:** Accepted
- **Date:** 2026-12-31

## Context

Earlier records use a trigger source called `HttpRequest` in their examples, but none defines it, and the interpreter only runs `Start` triggers and test cases. They do settle a lot about it:

- A source has a name, parameters, the built-in values it provides, and whether it can have a subject ([ADR 0025](0025-trigger-sources.md)).
- `@request` has a `path`, a `query`, a `body` and `files`. How a trigger declares its body's model, and what happens when a body doesn't match, was left to this source ([ADR 0024](0024-built-in-values.md)).
- A source authenticates its requests and gives claims, from which the interpreter finds the stored entity that is `@subject` ([ADR 0032](0032-authentication.md)). Where the claims come from was left to the interpreter, and this record doesn't settle it.
- How a refused request is reported is up to the interpreter ([ADR 0010](0010-security.md)), and so is what happens to an error that reaches a trigger ([ADR 0025](0025-trigger-sources.md)).
- How a reply is formed was left open, including whether a setting can use `@result` ([ADR 0024](0024-built-in-values.md)).

## Decision

The grammar below uses ISO/IEC 14977 EBNF, following the conventions of [ADR 0007](0007-actions.md).

### The source

```cant
trigger CreateTodo on HttpRequest
    endpoint POST /todos
    statusCode 201
    body {
        id := @result.@id,
        title := @result.title,
        status := @result.status,
    }
    responseHeaders {
        "x-resource-type" := "todo",
    }
    arguments
        title := @request.body.title
```

| | |
| --- | --- |
| **Name** | `HttpRequest` |
| **Parameters** | None |
| **Built-in values** | `@request` |
| **Subject** | Yes, but always `@anonymous` for now (see [Authentication](#authentication)) |

The source has five settings of its own, which no other source can have:

| Setting | Says | If it is left out |
| --- | --- | --- |
| `endpoint` | The method and path that the trigger answers | A compile-time error |
| `statusCode` | The reply's status, when the action succeeds | 200, or 204 if the action returns `VOID` and there is no `body` |
| `body` | The reply's body | What the action returned |
| `responseHeaders` | The reply's headers | Only the interpreter's own |
| `errors` | The status for each error the action can give | Every error is a 500 |

```ebnf
TriggerSetting   = AuthBlock | TriggerArguments | SourceParameters | Assertions
                 | Endpoint | StatusCode | ReplyBody | ResponseHeaders | ErrorStatuses
                 | ?comment? ;
Endpoint         = EndpointKeyword, Method, Path ;
Method           = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" ;
Path             = "/", [PathSegment, {"/", PathSegment}, ["/"]] ;
PathSegment      = ?path characters? | "{", Identifier, "}" ;
StatusCode       = StatusCodeKeyword, Expression ;
ReplyBody        = BodyKeyword, ObjectValue ;
ResponseHeaders  = ResponseHeadersKeyword, ObjectValue ;
ErrorStatuses    = ErrorsKeyword, ?indent?, {ErrorStatus | ?comment?}, ?dedent? ;
ErrorStatus      = Name, ":=", Expression ;
```

`body` and `responseHeaders` each take an object value, written as it is anywhere else ([ADR 0021](0021-collections.md)), so its items are separated by commas.

The settings can be in any order, alongside `arguments` and `auth`. `endpoint` is a setting, rather than parameters in a `parameters` block ([ADR 0025](0025-trigger-sources.md)), so that it reads as an endpoint is usually written. The method and path aren't strings, so neither is quoted, and a path can't interpolate a constant. A path's characters are letters, digits, `-`, `.`, `_`, `~` and percent-encoded bytes.

### Matching a request

- **Paths** start with `/`. A `{name}` stands for one whole segment, which can't be empty, as in `/invoices/{id}`. Its value is percent-decoded. A path that uses a name twice is a compile-time error.
- **The most specific trigger** runs. Segments are compared from the left, and written text comes before a `{name}`, so `/invoices/latest` is chosen over `/invoices/{id}`.
- **Clashes.** Two triggers with the same method, and paths that differ only in their parameters' names, are a compile-time error.
- **Trailing slashes** matter: `/invoices` and `/invoices/` are different paths.
- **`HEAD`** is answered as `GET` is, without the body.
- **A path that isn't valid,** such as one whose percent-encoding isn't UTF-8, gives 400.
- **No match** gives 404, or 405 if the path matches a trigger with another method.

If a query has the same name more than once, `@request.query` holds the first value.

### Entities from the path

An argument whose parameter is an entity can be given a path parameter. The path holds the entity's identifier, and the action gets the entity:

```cant
action GetTodo(todo: Todo): Todo
    body
        return todo

trigger GetTodo on HttpRequest
    endpoint GET /todos/{id}
    arguments
        todo := @request.path.id
```

- **The identifier** is the entity's `@id`, whatever the path parameter is called, not a field of its model or its `identity`. The interpreter gets the entity from its data store by that `@id` ([ADR 0050](0050-data-stores.md)).
- **When it is loaded.** The entity is loaded before the action runs, but after `auth`, so someone who isn't allowed to use an endpoint can't find out which entities exist. In the action, it is an entity like any other, so its fields and navigation fields can be used.
- **If there is no such entity,** the reply is 404 and the action doesn't run. This is so even if the parameter is optional.
- **Any method** can do this, so `PUT /todos/{id}` and `DELETE /todos/{id}` get the entity that they change or delete.
- **Only here.** The path parameter must be the whole argument, as above. Everywhere else, `@request.path.id` is still a `TEXT`, including in `auth`. Values from a query or a body can't become entities.
- An entity that has no data store can't be used this way, which is a compile-time error.

A client learns an entity's `@id` from a reply, either as `"@id"` when the entity is sent whole, or under any name that `body` gives it, as in `id := @result.@id`. The program still can't make an entity from an `@id` itself: the source does it ([ADR 0024](0024-built-in-values.md), [ADR 0029](0029-accessing-facets.md)).

### The request's body

`@request.body` is the request's JSON body. The trigger doesn't declare its model. Instead, the arguments that use it say what it must hold:

- **A field.** In `title := @request.body.title`, the body's `title` must have the type of the action's `title` parameter. If that parameter is optional, the body can leave the field out.
- **The whole body.** In `todo := @request.body`, the body must fit the model that is the type of the `todo` parameter.

The compiler works out one shape for the body from all the arguments. Two arguments that need different types for the same field are a compile-time error. The body can only leave a field out if every argument that uses it can do without it. `@request.body` can also be used elsewhere, such as in `auth` or in part of an expression, but only for fields whose type an argument has settled in one of these two ways. The whole body can't be used elsewhere, and neither can `@request` on its own.

JSON is read by the rules for secrets ([ADR 0049](0049-secrets.md#reading-json)), so a parameter whose type can't be in a secret's model can't take a value from the body. Members that no argument uses are ignored. Using `@request.body` in a `GET` trigger is a compile-time error.

A trigger that doesn't use `@request.body` ignores any body it is sent. For one that does:

| Problem | Status |
| --- | --- |
| The body isn't JSON, or doesn't have the shape the arguments need | 400, listing every field that is wrong |
| Its `Content-Type` isn't `application/json`, or it is compressed | 415 |
| It is larger than 1 MiB | 413 |

### Authentication

How a request is authenticated is left to a later record. Until then, `HttpRequest` gives no claims, so `@subject` is always `@anonymous` ([ADR 0032](0032-authentication.md)). A trigger can still have an `auth` block, and its rule is still checked, so one that needs a known subject refuses every request rather than letting everyone in.

### Handling a request

1. The trigger is chosen from the method and path.
2. The body is read and checked. This comes before `auth`, since a rule can use `@request.body`.
3. The `auth` rule is evaluated, if there is one. If it is `false`, the reply is 401.
4. Entities named in the path are loaded. If one doesn't exist, the reply is 404.
5. The action runs.
6. The reply is made from what the action returned, with any `statusCode`, `body` and `responseHeaders`, or from the error that the action ended with and `errors`.

### The reply

By default, what the action returns is sent as JSON, with status 200 and no extra headers. If it returns `VOID`, there is nothing to send, so the reply is 204 with no body. If it returns an optional that is empty, the reply is 404.

`statusCode`, `body` and `responseHeaders` each override one part of that, for when the reply should differ from what the action returns. They only apply when the action succeeds. They are worked out after it returns, and only if it didn't give an error or an empty optional, so in them `@result` has the action's return type, without the `?` if it has one, and needs no check. They can also use `@request`, `@subject` and `@now`.

- **`statusCode`** must be a constant expression, and a whole number from 200 to 299. With 204, nothing is sent, so it can't be used with a `body`. An action that returns `VOID` can have a `body`, and then the default is 200.
- **`body`** is an object value, and is sent as JSON. It says exactly which fields are sent. A reply that isn't an object, such as a list, is sent by leaving `body` out.
- **`responseHeaders`** gives each header a value that can be converted to text ([ADR 0011](0011-converting-values-to-text.md)). Names ignore case, so giving one twice is a compile-time error, as is one that isn't a valid header name, or that the interpreter sets itself: `Content-Type`, `Content-Length`, `Transfer-Encoding` and `Connection`. A value that a header can't hold, such as one with a line break, makes the reply a 500.

If the action returns `VOID`, using `@result` is a compile-time error.

Values are written as they are read from JSON, with these additions:

- **An entity** is an object with the fields it exposes, by their exposed names, and its `@id`, as a member called `"@id"`. No field can have that name, so the two never clash. Hidden fields are never written, and neither are navigation fields, which could lead to every other entity. An entity inside another value, such as in a model's field, is written in the same way.
- **A page** is an object with `items`, `total`, `offset` and `size`.
- **An empty slot** in an array is skipped, as `for` skips it ([ADR 0021](0021-collections.md)), so an array with only empty slots is `[]`.
- **An empty optional** is left out when it is an object's member, so `dueDate := @result.dueDate` needs no check.

A reply that would hold a `SECRET`, a `FILE`, a stream or the whole of `@subject` is a compile-time error, whether it comes from `body`, from what the action returns, or from the data of an error in `errors`.

#### Errors

`errors` gives a status to each error that a client should be told about:

```cant
trigger Register on HttpRequest
    endpoint POST /users
    statusCode 201
    arguments
        email := @request.body.email
    errors
        Errors::Duplicate := 409
        EmailNotAllowed := 422
```

Each line names an error that the action can give ([ADR 0023](0023-error-handling.md)). Its status must be a constant expression, and a whole number from 400 to 599. Naming an error twice, or one that the action can't give, is a compile-time error. An action that `raises @all` can give any error.

The reply has the error's name, and its data if it has any, written as any other reply is:

```json
{ "error": "EmailNotAllowed", "data": { "domain": "example.com" } }
```

Any other error, and any panic, is a 500 with only `{ "error": "InternalError" }`. The details, with their position in the source, go to standard error. So an error's data is only sent to a client when the trigger lists that error. A panic ends only its own request.

The 404 for an entity in the path that doesn't exist comes from the interpreter, not from the action, so it doesn't need a line in `errors`.

The other replies that the interpreter makes itself have the same shape, such as `{ "error": "BadRequest", "problems": ["its field title must be a string"] }`. Their names are `NotFound`, `MethodNotAllowed`, `BadRequest`, `Unauthorized`, `ContentTooLarge`, `UnsupportedMediaType` and `ServiceUnavailable`. No problem repeats a value that was sent. A 405 has an `Allow` header.

If a path or query value is passed to a parameter whose type is an enum, and isn't one of its values, the reply is 400.

### Running a server

`cant run` runs a program's `Start` triggers first. Then, if the program has an `HttpRequest` trigger, it listens for requests until it is stopped:

```sh
cant run main.cant                              # http://127.0.0.1:3000
cant run main.cant --port 8080 --host 0.0.0.0
```

- **`--port`** defaults to the `PORT` environment variable, or 3000.
- **`--host`** defaults to `127.0.0.1`, so a program can't be reached from other machines unless it is told to be.
- **Once it is listening,** it writes `Listening on http://127.0.0.1:3000` to standard error, since standard output is the program's own. If it can't listen, it exits with 1.
- **If a `Start` trigger fails,** or returns a number other than 0, the program exits with that code and never listens ([ADR 0048](0048-exit-codes.md)).
- **Stopping.** On `SIGINT` or `SIGTERM`, it accepts no more requests, waits for those it has started, closes its stores, and exits with 0. A second signal stops it at once.
- **At the same time.** Requests can overlap, as triggers' actions already can ([ADR 0036](0036-native-modules.md#concurrency)). Each has its own `@request`, `@subject`, `@now` and `@result`.
- **HTTPS** is left to a proxy in front of the program.

### Keywords

`endpoint`, `statusCode`, `body`, `responseHeaders` and `errors` are only special in a trigger's block. The methods are only special after `endpoint`. All of them can still be used as names.

### What the interpreter needs first

An object can't hold a collection yet when a program runs. Bodies and replies often need to, so that comes first. `COMPILED_FORMAT` becomes 6.

## Deferred

- **Authentication.** Where a request's claims come from, and what is sent to a subject who is known but not allowed.
- **Reading headers and cookies.** A trigger can't see a request's headers. A reply can set them, but only one `Set-Cookie`.
- **Redirects,** since `statusCode` can't be a 3xx.
- **Shaping each item of a list.** Cant has no expression that turns one list into another, so each entity in a list is sent with all of its exposed fields, unless the action returns models.
- **Sharing the start of a path** between triggers. A path isn't a string, so it can't use a constant ([ADR 0034](0034-top-level-constants.md)).
- **Typed path and query values.** They are `TEXT`, so an action that needs a `NUMBER` converts it itself.
- **Uploads and downloads.** The interpreter can't hold a `FILE` yet. Until it can, using `@request.files` is a compile-time error.
- **Replies that aren't JSON,** such as HTML or plain text.
- **CORS,** so a page from another origin can't call a program directly.
- **Limits** that a program can set: the size of a body, how long a request can take, and how many can run at once.
- **Testing a trigger.** A test case runs an action ([ADR 0037](0037-test-case-trigger-source.md)), not the route, `auth` rule and reply of another trigger.

## Consequences

- One trigger shows everything about an endpoint: its method and path, who can use it, what it passes to the action, and what it replies.
- An action doesn't know that it is answering a request, so it can also be called by other actions and by tests.
- The action's parameters are the only place that a body's types are written, so the two can't disagree. The cost is that changing a parameter's type changes what clients must send.
- A body is checked before the action runs, so the action never sees one that doesn't fit.
- A simple endpoint needs only `endpoint` and `arguments`. The cost is that, without a `body`, a field added to a model, or exposed by an entity, is sent to clients too. A `body` that lists its fields prevents that.
- An action that works on one entity takes that entity, not its identifier, so it has no lookup to write and no missing entity to handle.
- Errors are private unless a trigger lists them. The cost is that a forgotten error is a 500, which the compiler doesn't warn about.
- `HttpRequest` has settings that no other source has, so the parser accepts them in any trigger, and the compiler rejects them where they don't belong.
- As before, a trigger with no `auth` block lets anyone in ([ADR 0010](0010-security.md)), which matters more now that requests come from a network.
- Clients see entities' `@id`s. If a store numbers its entities in order, its `@id`s hint at how many there are.
- Until authentication is settled, every endpoint is either open to anyone who can reach it or refuses everyone, so a program shouldn't be served to a network it doesn't trust.
- Because a body is read before `auth`, someone who isn't allowed to use an endpoint can still learn what its body should look like.
- Cant has no transactions ([ADR 0050](0050-data-stores.md)), so two requests that change the same entity can overwrite each other.
