# @dancrumb/cant-lsp

## 0.21.0

### Minor Changes

- `cant run` can now change an object's fields, as in `team.name := "Core"` and `delete team.lead` (ADR 0027). An object written without a model, then given for one, is now the same object, so the caller sees the changes, and objects in a named list are given their model and defaults too. A named object given for a map now runs, and is a copy. `delete team["name"]` on a required field is now a compile-time error, and so is an assignment such as `team.scores[i] := 1` in an action that doesn't list `IndexBeforeStart`. The actions of `cant::Collections` now give back the same objects they were given, rather than copies.

- Programs can store entities, and find, change and remove them (ADRs 0050 and 0051):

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

- Programs can answer HTTP requests (ADR 0053):

  - A trigger on `HttpRequest` has an `endpoint`, such as `endpoint GET /todos/{id}`. Its arguments can use `@request.path`, `@request.query` and `@request.body`, and the action's parameters say what the body must hold. A request that doesn't fit gets a 400 that lists every problem.
  - A parameter that is an entity can take a path parameter, as in `todo := @request.path.id`. The entity with that `@id` is loaded first, and the reply is 404 if there isn't one.
  - The reply is what the action returns, as JSON. `statusCode`, `body` and `responseHeaders` change that, and `errors` gives a status to each error that clients should be told about. Any other error is a 500 that says nothing more.
  - `cant run` listens on `http://127.0.0.1:3000` until it is stopped, or on another `--port` (or `PORT`) and `--host`.

  Requests can't be authenticated yet, so `@subject` is always `@anonymous`. Don't serve a program to a network you don't trust.

  Also, an action can now use an optional parameter that has no default and was left out. An empty optional passed to a parameter with a default now gives the default, where before the parameter held nothing.

  The compiled program format is now 6, so programs built with an earlier version need building again.

- Constants can hold arrays, maps and sets, and values can be `readonly` (ADR 0054). `readonly` before a type, as in `regions: readonly [TEXT]`, means that nothing can be changed through it, including what is inside. A constant that holds a collection or an object is always `readonly`, and every use of it gives the same one, so `regions == regions` is `true`. The new `Collections::copy` gives a copy that can be changed, and the standard library's actions that only read a collection take a `readonly` one. A base value in a constant, a test case's `subject` or its `secrets` is converted to the enum that is expected, and one that isn't a member is a compile-time error. Some programs need a change: an action that is given a constant object must take it as `readonly`, or be given a copy. The compiled program format is now 7.

- A program can read a stored entity's identifier, as in `task.@id` (ADR 0024). It is a `TEXT`, which the entity's data store chooses, so a program can't change it.

- Programs can use secrets, such as API keys, without holding them in their source (ADR 0049):

  - `secretsStore Vault from "./vault.js"` declares where secrets come from: a JavaScript file, or a store that a module exports. The new `cant::Secrets` module exports `Environment`, which reads environment variables.
  - `secret KEY from Vault` declares a secret, which is `TEXT` unless it has another type, as in `secret LOGIN: DbLogin from Vault`. If the type is a model, the store holds it as JSON.
  - `SECRET(T)` is the type of a secret, and `SECRET` alone means `SECRET(TEXT)`. The compiler rejects writing one as text, comparing it, or putting it in an object or a collection. `reveal` gives the value it holds.

  Every secret is read before any trigger runs. If any can't be, the program doesn't start, and every problem is reported.

  `SECRET` and `reveal` are now reserved, so a program can't use them as names. The compiled program format is now 3, so programs built with an earlier version need building again.

- A collection that something else holds can no longer be used as one of a wider type, such as a `[TEXT]` as a `[UNKNOWN]`, or a list of enum values as a `[TEXT]`, since a value that doesn't fit could be put in it (ADR 0055). Take it as `readonly`, write it in place, or give a copy, made with `Collections::copy`. The same goes for a named object given as a model with a wider field. Narrowing with `instanceOf` to a collection type now gives a `readonly` one. An enum value is now an instance of its value type when the program runs, and a value of an enum's value type is an instance of the enum if it is one of its values.

### Patch Changes

- Updated dependencies:
  - @dancrumb/cant-compiler@0.21.0
  - @dancrumb/cant-shared@0.21.0

## 0.20.0

### Minor Changes

- Two imports that bring in different symbols with the same name are no longer an error at the imports (ADR 0038). The name is ambiguous where both place it, and an `ambiguous-name` error is reported only where it is used without its module, so `import Text` and `import Collections` can both be imported, with `Text::length` and `Collections::length` telling their `length`s apart. Completions leave the ambiguous name out.

### Patch Changes

- Updated dependencies:
  - @dancrumb/cant-compiler@0.20.0
  - @dancrumb/cant-shared@0.20.0

## 0.19.0

### Minor Changes

- Check `cant::` imports in the editor against the standard library of the Cant that runs the program (ADR 0031), rather than the copy bundled into the extension. The language server looks up from the entry module for the `stdlib` folder of a `@dancrumb/cant-compiler` package: the package itself or a `packages/compiler` beside it, as in Cant's own repository, where unsaved changes to its files are seen; then the one the installed `@dancrumb/cant` uses, in `node_modules`. It falls back to its own copy. So a new standard library action, such as `IO::readline`, can be used as soon as the installed Cant has it. A compiler `Host` can now give a `standardLibrary`, and `findStandardLibrary` and `standardLibraryIn` are exported.

### Patch Changes

- Updated dependencies:
  - @dancrumb/cant-compiler@0.19.0
  - @dancrumb/cant-shared@0.19.0

## 0.18.0

### Minor Changes

- Add `cant::Console`, the standard library module for logging (ADR 0044). The compiler ships `stdlib/Console.cant`, which declares `LogLevel` (`Error`, `Warn`, `Info`, `Debug`, `Trace`), an action for each level, `error`, `warn`, `info`, `debug` and `trace`, each taking `message: TEXT` and `data?: {UNKNOWN}`, and `log`, which also takes `level?: LogLevel := LogLevel.Info`. The interpreter implements them: each call writes one line to the program's `@stderr`, the level padded to five characters, the message, and the data's members as text, two spaces after it, and never raises, dropping a line it can't write. The interpreter also evaluates map literals, gives maps to native code as a `Map`, and converts them to text, and gives standard library actions the program's streams in their context.

- Let an object of a named model be given where a `{UNKNOWN}` is expected (ADR 0027), such as `Console::warn(message := "Low", data := disk)`. It is given as a copy: a new map of the object's fields that have values, so a change made through the map never reaches the object. It still can't be given for a map of any other type. A compiled program records the copy as a new `copyToMap` expression (ADR 0039), which the interpreter evaluates.

### Patch Changes

- Updated dependencies:
  - @dancrumb/cant-compiler@0.18.0
  - @dancrumb/cant-shared@0.18.0

## 0.17.0

### Patch Changes

- Updated dependencies:
  - @dancrumb/cant-compiler@0.17.0
  - @dancrumb/cant-shared@0.17.0

## 0.16.0

### Patch Changes

- Updated dependencies:
  - @dancrumb/cant-compiler@0.16.0
  - @dancrumb/cant-shared@0.16.0

## 0.15.0

### Patch Changes

- refactor: get rid of single-line blocks

- Updated dependencies:
  - @dancrumb/cant-compiler@0.15.0
  - @dancrumb/cant-shared@0.15.0

## 0.14.0

### Minor Changes

- The language server colours `.cant` files with semantic tokens that say what each name is: actions as functions, models and errors as types, enums, entities, type parameters, parameters, locals, constants (read-only), fields as properties, enum members, namespaces, and built-in values and types. Comments are coloured as comments, in `.cant` files and in Markdown's `cant` code blocks, which the extension still colours from the tokenizer. **Toggle Line Comment** now works in `.cant` files.

### Patch Changes

- The standard library's own source files, in `@dancrumb/cant-compiler`'s `stdlib` folder, are checked as the standard library modules they declare, so editing `IO.cant` or `Collections.cant` no longer reports `ReadStream`, `WriteStream`, type parameters or `Collection<T>` as errors, and `cant check` accepts them. A file with the same name anywhere else is still an ordinary module.

- Updated dependencies:
  - @dancrumb/cant-compiler@0.14.0
  - @dancrumb/cant-shared@0.14.0

## 0.13.0

### Minor Changes

- Declare `cant::Collections` in Cant, with generic signatures (ADR 0043). Standard library modules can declare type parameters on actions, as in `values<T>(map: {T}): [T]` or `concat<C: Collection>(src: C, tgt: C): C`, and write the generic type `Collection<T>`; a program that does either gets a compile-time error. The compiler ships `stdlib/Collections.cant`, and checks calls to its actions: it works out each call's type parameters from its arguments, reports collections of the wrong kind or element type, and gives the call's result its precise type, so `concat` of two `[NUMBER]`s is a `[NUMBER]`. The parser and formatter handle type parameters and generic types, and compiled programs write them as `typeParameter` and `collection` types. Hovering over a `cant::Collections` action shows its declaration.

- Declare `cant::Errors` in Cant (ADR 0023). The compiler ships `stdlib/Errors.cant`, which declares the eight built-in errors, with no `data`, so every standard library module is now declared in Cant and loaded from its source. A compiled program still records the built-in errors whether or not it imports `cant::Errors`. The compiler no longer exports `STANDARD_LIBRARY` and `StandardKind`; it exports `STANDARD_SOURCES`, the Cant source of each standard library module, by name.

- Declare `cant::IO` in Cant (ADR 0042). The compiler ships `stdlib/IO.cant` and loads it when a program imports `cant::IO`, so calls are checked against its declarations: `write(message: TEXT, stream?: WriteStream := @stdout): VOID` and `read(stream?: ReadStream := @stdin): [NUMBER]`, which both raise `StreamError`. `WriteStream` and `ReadStream` are internal types that only standard library modules can write: a `WriteStream` is `@stdout` or `@stderr`, and a `ReadStream` is `@stdin` or a `FILE`. A compiled program records `cant::IO`'s actions as standard actions, includes its source in the source map, and writes a `ReadStream` as a stream type with `file: true`. The language server shows `cant::IO`'s declarations on hover, and gives no location for them. The interpreter's implementation is still to come.

- Declare `cant::Time` in Cant (ADR 0026). The compiler ships `stdlib/Time.cant`, with `addDays`, `addMonths`, `addYears`, `format` and `parse`, and the errors `UnknownTimeZone`, `NotWholeNumber` and `InvalidDateTime`, and checks calls to them: arguments of the wrong type, a `style` that isn't `"date"`, `"time"` or `"dateTime"`, and results whose errors are never handled. Hovering over a `cant::Time` action shows its declaration.

### Patch Changes

- Updated dependencies:
  - @dancrumb/cant-compiler@0.13.0
  - @dancrumb/cant-shared@0.13.0

## 0.12.0

### Minor Changes

- Add a formatter (ADR 0041). `cant fmt <files...>` prints each file formatted, `--write` rewrites the files that change, and `--check` lists the files that aren't formatted and exits with 1. The formatter indents blocks by four spaces, spaces operators, `:=`, commas and type annotations, writes only the parentheses that are needed (and around `and` inside `or`, and a prefix operator in the base of `**`), and puts each item of a collection that spans lines on its own line with a trailing comma. It never wraps lines, keeps literals as written, keeps comments, lining up trailing comments on consecutive lines, and keeps single blank lines. It checks that its output means the same and has the same comments. The language server formats documents, so the VS Code extension supports **Format Document** and format on save. `@dancrumb/cant-shared` exports `format`, and `comments`, which finds the comments in Cant source.

### Patch Changes

- Updated dependencies:
  - @dancrumb/cant-compiler@0.12.0
  - @dancrumb/cant-shared@0.12.0

## 0.11.0

### Patch Changes

- Updated dependencies:
  - @dancrumb/cant-compiler@0.11.0
  - @dancrumb/cant-shared@0.11.0

## 0.10.3

## 0.10.2

## 0.10.1

### Patch Changes

- initial publish of some packages

## 0.10.0

### Patch Changes

- Updated dependencies:
  - @dancrumb/cant-compiler@0.10.0
  - @dancrumb/cant-shared@0.10.0

## 0.9.0

### Patch Changes

- Updated dependencies:
  - @dancrumb/cant-compiler@0.9.0
  - @dancrumb/cant-shared@0.9.0

## 0.8.0

### Minor Changes

- The language server, `cant-lsp`, checks each open `.cant` file as the entry of a program and reports every problem `cant check` finds, in that file and in the modules it imports, using the editor's unsaved text. It also offers go to definition, find references, hover, the document outline and completion of keywords, visible names and locals. The VS Code extension starts it for `.cant` files. The compiler now exports `symbolOf`, and the shared package exports `KEYWORDS`.

### Patch Changes

- Updated dependencies:
  - @dancrumb/cant-compiler@0.8.0
  - @dancrumb/cant-shared@0.8.0

## 0.7.0

### Patch Changes

- Updated dependencies:
  - @dancrumb/cant-shared@0.7.0

## 0.6.0

### Patch Changes

- Updated dependencies:
  - @dancrumb/cant-shared@0.6.0

## 0.5.0

### Patch Changes

- Updated dependencies:
  - @dancrumb/cant-shared@0.5.0

## 0.4.0

### Patch Changes

- Updated dependencies:
  - @dancrumb/cant-shared@0.4.0

## 0.3.2

## 0.3.1

## 0.3.0

### Patch Changes

- Updated dependencies:
  - @dancrumb/cant-shared@0.3.0

## 0.2.0

### Patch Changes

- Updated dependencies:
  - @dancrumb/cant-shared@0.2.0
