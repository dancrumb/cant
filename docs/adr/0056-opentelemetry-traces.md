# 0056. OpenTelemetry traces

- **Status:** Accepted
- **Date:** 2027-01-01

## Context

`cant run` can serve HTTP requests ([ADR 0053](0053-http-requests.md)) and keep entities in data stores ([ADR 0050](0050-data-stores.md)). When a request is slow or fails, all there is to go on is its status and, for a 500, a panic on standard error. Nothing says how long the action took, which stores it called, or which of a caller's requests it was part of.

[OpenTelemetry](https://opentelemetry.io/) is the usual way to record that. A **trace** is the record of one piece of work, made of **spans**: timed operations, each with a name, attributes and usually a parent. A program makes spans through OpenTelemetry's **API**, which does nothing until an **SDK** is registered with it. The SDK decides which spans to keep, and an **exporter** sends them to a **collector**.

Several things constrain the design:

- Most programs won't be traced, and shouldn't pay for it.
- Nothing may expose a secret ([ADR 0049](0049-secrets.md)), and a refused request's reply never repeats a value that was sent ([ADR 0053](0053-http-requests.md)). Traces usually go to another system, often another company's, so they need at least as much care.
- Standard output is the program's own, and so is the exit code ([ADR 0048](0048-exit-codes.md)).
- A test run uses no credentials and reaches no real service ([ADR 0052](0052-running-tests.md)).

OpenTelemetry's packages were checked on the date above, with `@opentelemetry/api` 1.10.0 and `@opentelemetry/sdk-node` 0.303.0. Some of what the SDK does by default matters here:

- It attaches the computer's name, the user's name and the whole command line to every trace.
- It writes some of its own messages to standard output.
- With no collector listening, it took 8 seconds to give up when the program ended, and 10 with one that never answered.

## Decision

`cant run` can record traces of triggers, HTTP requests and data store calls. It does so only when the standard `OTEL_*` environment variables ask for it. Nothing is added to the language, and `COMPILED_FORMAT` doesn't change.

### Turning it on

```sh
npm install --global @dancrumb/cant @opentelemetry/sdk-node
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 cant run todo.cant
```

Tracing is on when any of these is set, and not empty:

- `OTEL_TRACES_EXPORTER`, which names the exporters: `otlp` or `console`;
- `OTEL_EXPORTER_OTLP_ENDPOINT` or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, which say where the collector is;
- `OTEL_CONFIG_FILE`, which names a file that configures the whole SDK.

`OTEL_SDK_DISABLED=true` or `OTEL_TRACES_EXPORTER=none` turns it off, whatever else is set.

- **No flag.** Whoever deploys a program already sets these variables, and the SDK already reads them. A flag would be a second way to say the same thing. How a program is traced is also not the program's concern, so nothing in its source mentions it.
- **Everything else** is configured by the SDK's own variables, such as `OTEL_TRACES_SAMPLER`, `OTEL_EXPORTER_OTLP_HEADERS` and `OTEL_PROPAGATORS`, which mean [what OpenTelemetry says they do](https://opentelemetry.io/docs/specs/otel/configuration/sdk-environment-variables/).
- **The service's name** is the entry module's file name without its extension, such as `todo`, unless `OTEL_SERVICE_NAME` or `OTEL_RESOURCE_ATTRIBUTES` gives one.
- **Traces only.** `cant` starts no metrics or logs, unless `OTEL_CONFIG_FILE` configures them.
- **`console`** writes to standard output, as OpenTelemetry defines it, so it is mixed with the program's own. It is only for trying things out.

When tracing is off, `cant` doesn't load the SDK, makes no spans, and ignores any trace context that a request has.

### Dependencies

| Package | Depends on | Why |
| --- | --- | --- |
| `@dancrumb/cant-interpreter` | `@opentelemetry/api` | Makes the spans |
| `@dancrumb/cant` | `@opentelemetry/sdk-node`, as an optional peer | Starts the SDK, and stops it |

The interpreter uses only the API, as OpenTelemetry asks of libraries. So a program that embeds the interpreter with its own SDK gets the same spans.

The SDK is an **optional peer dependency**: installing `cant` doesn't install it, and whoever wants traces adds it. It is loaded only when tracing is on, from where `cant` is installed, or else from the program's root. These are the costs that decided it:

| | Packages | Size on disk | Time to load |
| --- | --- | --- | --- |
| `@dancrumb/cant` 0.21.0, with its dependencies | 55 | 15 MB | |
| `@opentelemetry/api` | 1 | 0.6 MB | 12 ms |
| `@opentelemetry/sdk-node` | 68 | 29 MB | 105 ms |

So everyone pays for the API, and only those who use tracing pay for the rest.

- **If the SDK isn't installed,** and tracing is on, `cant run` writes a warning to standard error that says how to install it, and runs the program without traces. Some platforms set `OTEL_*` variables for every program, and that mustn't stop one that used to run.
- **If an SDK is already registered,** such as by `node --import`, `cant` uses it, and doesn't start or stop another. That is how to add OpenTelemetry's own instrumentation, such as for a database driver, which has to be loaded first.
- **If the interpreter's copy of the API is newer than the SDK's,** OpenTelemetry silently records nothing. `cant` checks for this after starting the SDK, and warns.
- **Node.js.** The SDK needs 22.15, and Cant's packages allow any 22. They now need 22.15 too.

### Spans

| Span | Name | Kind | Parent |
| --- | --- | --- | --- |
| A `Start` trigger | `Start Main`: the source, then the action | Internal | None |
| An HTTP request | `PATCH /todos/{id}`: the method, then the trigger's path | Server | The caller's span, if the request names one |
| A data store call | `update Todo`: the method, then the entity | Client | The trigger or request that made it |

So changing a to-do in [`examples/todo`](../../examples/todo) gives:

```text
PATCH /todos/{id}          http.response.status_code 200
├─ getOne Todo             finds the entity in the path
└─ update Todo
```

- **A request is one span,** not one for the request and another for its trigger, since each request runs at most one. It starts when the request arrives, and ends once the reply is sent, or the client has gone, and the action has finished.
- **A request that matches no trigger** has a span too, named only by its method, such as `GET`.
- **Every call to a store** has a span, including those a program doesn't write itself, such as loading an entity when its field is first read. So a loop that makes a query for each entity is easy to see. `close` has none.
- **Anything else** has no span: calls to actions, `auth` rules, reading secrets, and opening stores.

### Attributes

Names come from OpenTelemetry's semantic conventions for [HTTP](https://opentelemetry.io/docs/specs/semconv/http/http-spans/) and [databases](https://opentelemetry.io/docs/specs/semconv/db/database-spans/), both of which are stable. Those that start with `cant.` are Cant's own.

| Span | Attribute | Example |
| --- | --- | --- |
| Triggers and requests | `cant.trigger.source` | `HttpRequest` |
| | `code.function.name`, the action | `todo.cant#UpdateTodo` |
| Requests | `http.request.method`, or `_OTHER` if it isn't a standard one | `PATCH` |
| | `http.route` | `/todos/{id}` |
| | `url.scheme` | `http` |
| | `url.path`, as the trigger's path, not the one that was sent | `/todos/{id}` |
| | `http.response.status_code`, if a reply was sent | `200` |
| Store calls | `db.system.name` | `cant.data_store` |
| | `db.operation.name` | `update` |
| | `db.collection.name`, the entity | `Todo` |
| | `cant.data_store.name` | `Main` |
| Any that failed | `error.type` | `500` |

`db.system.name` is required, and should be the database's own name, such as `sqlite`. The interpreter can't tell what is behind a store, so it gives a fixed name instead.

### Failures

A span that failed has the status `Error` and an `error.type`. Any other has no status.

| What happened | `error.type` |
| --- | --- |
| A panic | `Panic` |
| An error that nothing handled, or that a request's trigger doesn't list in `errors` | The error, such as `todo.cant#BlankTitle` |
| Any other 5xx reply | Its status, such as `503` |
| The client went away before the reply was sent | `disconnected` |
| A `Start` trigger returned an exit code other than 0 | The code, such as `3` |
| A store threw | The name of what it threw, such as `TypeError` |
| A store gave a result of the wrong form | `InvalidResult` |

- **A 4xx reply isn't a failure** of the server, as the conventions say, so it has no status.
- **`"duplicate"` and `"missing"`** aren't failures of a store, since they are results that it is meant to give.
- **Contents that don't fit an entity's model** are only found once the call is over, so they fail the trigger or request, not the store's span.
- **Messages are never recorded,** although the conventions suggest it. A panic's message can hold anything, such as the value in a failed `assert`, or the text of a database's error. It still goes to standard error, as now.

### What is never recorded

No value that a client sends, a store holds or a program works out is recorded. That covers:

- secrets, whether or not they have been revealed, and stores' parameters;
- entities' contents and their `@id`s, and `@subject`;
- the bodies of requests and replies, and all headers, both ways;
- queries: `url.query` is left out, even though the conventions ask for it;
- the values in a path: `url.path` is the trigger's path, the same as `http.route`. If a request matches no trigger, nothing says which parts are values, so `url.path` is left out;
- the conditions of a `find`, including the values in them;
- clients' addresses and user agents;
- the messages of errors and panics;
- the computer's name, the user's name and the command line, unless `OTEL_NODE_RESOURCE_DETECTORS` or `OTEL_CONFIG_FILE` asks for them.

What is recorded comes from the program's source, apart from the method, the status, the times, and the identifiers of the traces. There is no setting to record more.

This covers the interpreter's spans. Native code is trusted ([ADR 0036](0036-native-modules.md#trust)), and can record what it likes in its own.

### Trace context

**Coming in.** A request's `traceparent` header, as [W3C Trace Context](https://www.w3.org/TR/trace-context/) defines it, is continued: its span joins the caller's trace, and by default is kept only if the caller's was. Without one, or with one that isn't valid, the request starts a new trace. `OTEL_PROPAGATORS` chooses other formats, or `none`.

If a span is already active when a request arrives, such as from OpenTelemetry's own HTTP instrumentation, that is the parent instead.

**Inside a store.** A store's method runs with its call's span active, so native code can find it with the standard API. A database driver that is instrumented then adds its own spans under it:

```text
PATCH /todos/{id}
├─ getOne Todo
│  └─ SELECT Todo          from the driver's own instrumentation
└─ update Todo
   └─ UPDATE Todo
```

`NativeContext` doesn't change, since the API already gives native code the active span. Its copy of `@opentelemetry/api` can be a different one from the interpreter's, as long as it isn't newer than the SDK's.

**Going out.** Cant has no way to make an HTTP request yet. Native code that makes one passes on the trace context itself, or uses an instrumented client.

### Sending traces

Spans are sent in batches, in the background, so a request never waits for the collector.

- **When the program ends,** whether it finished, panicked or was told to stop, `cant run` closes the stores, and then sends the spans that are left. It waits for at most 5 seconds, and then exits anyway.
- **When it is killed,** spans that haven't been sent are lost. That includes a second `SIGINT` or `SIGTERM` to a server, and a first one during a `Start` trigger.
- **If the exporter fails,** the program carries on, and its exit code and replies don't change. The spans are dropped after the SDK's own retries.
- **The SDK's messages** go to standard error, never standard output. Only warnings and errors are shown, unless `OTEL_LOG_LEVEL` says otherwise, and one that repeats is shown once.
- **A mistake in the configuration** is a warning, and never stops the program.

### Tests

`cant test` never records a trace, whatever the environment says. It doesn't load the SDK, and the interpreter makes no spans for a test case, even if an SDK is already registered. So a CI job that sets `OTEL_*` variables for its own use doesn't fill them with test cases.

### Alternatives

- **The SDK as an ordinary dependency.** Tracing would work with no second install, but everyone would get three times as much on disk, and twice as many packages to trust.
- **Only the SDK's parts that traces need,** which is 11 packages and 14 MB. `cant` would then have to read many of the `OTEL_*` variables itself, and keep up as they change.
- **Only the API,** leaving everyone to register an SDK with `node --import`. It costs nothing, and still works, but each user would have to write a set-up file, and get right what this record does about standard output, private data and exiting.

## Deferred

- **Metrics and logs,** including putting a trace's identifier in the panic it belongs to.
- **Spans for actions,** and a way for a program to make its own spans or attributes.
- **Recording more,** such as query values or `@id`s, for those who choose to.
- **The database's own name.** A store could say what it is, such as `sqlite`, for `db.system.name`.
- **Secrets stores and starting up.**
- **Other trigger sources,** each of which settles its own span when it is added.
- **Not trusting a caller's trace context,** such as starting a new trace that links to it.

## Consequences

- A slow or failing request can be traced to the store call behind it, with no change to the program, its stores or how it is built.
- A program is traced in the same way as the services around it, and appears in the same traces.
- Those who don't use tracing get one more small package and about 12 ms more start-up time.
- Tracing takes a second install, and a set-up that forgets it gets a warning and no traces.
- Traces are safe to send to another company by default. The cost is that they don't say which entity or query was involved, or why something panicked. That has to be matched by time with standard error, until logs are added.
- Leaving out `url.query` and messages, and sometimes `url.path`, departs from the conventions, so a tool that expects them shows less.
- The same call can have two client spans, one from the interpreter and one from an instrumented driver, which some tools count twice.
- `@opentelemetry/sdk-node` is still experimental, and any of its releases can break `cant`. Only the `cant` command uses it, so the interpreter isn't affected.
- Anyone who can reach a traced program can send a `traceparent` that makes it record every request, or adds to someone else's trace. A program open to the internet should have a proxy that removes the header, or set `OTEL_PROPAGATORS=none`.
- A program that makes many store calls makes as many spans. When they come faster than they can be sent, the SDK drops some.
- A collector that can't be reached adds up to 5 seconds to the end of each run, which matters most for short programs. After that, `cant run` has to end the process itself, since the SDK's retries would otherwise keep it alive.
- Node.js 22.0 to 22.14 are no longer supported.
