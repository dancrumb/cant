# @dancrumb/cant-interpreter

## 0.21.0

### Minor Changes

- `cant test` runs a program's test cases, and reports which passed (ADR 0052):

  - With no arguments, it runs every `*.test.cant` file under the current directory. It also takes files, compiled programs and directories, and `--name` chooses test cases by name.
  - Each test case has its own storage in memory, an empty `@stdin`, and its own `@now` and random numbers. What it writes is shown only if it fails. A program's data stores and secrets stores are never used.
  - `TestCase` has a new parameter, `secrets`, which gives the secrets that the test case uses, as an object or a constant that holds one.

  The interpreter now also runs `raise`, `assert`, and `@subject` with its predicates: `is`, `can` and roles.

  Some programs behave differently:

  - `@now` keeps the same value for the whole of a trigger's run, as documented. Before, it moved on.
  - A `Start` trigger's `auth` rule is now applied. If it is false, the program panics rather than running the action.
  - The compiled program format is now 5, so programs built with an earlier version need building again.

- `cant run` can now change an object's fields, as in `team.name := "Core"` and `delete team.lead` (ADR 0027). An object written without a model, then given for one, is now the same object, so the caller sees the changes, and objects in a named list are given their model and defaults too. A named object given for a map now runs, and is a copy. `delete team["name"]` on a required field is now a compile-time error, and so is an assignment such as `team.scores[i] := 1` in an action that doesn't list `IndexBeforeStart`. The actions of `cant::Collections` now give back the same objects they were given, rather than copies.

- Objects can hold arrays, sets, maps and entities when a program runs. Before, a program that put one in an object's field stopped with a panic.

  - A secret whose type is a model, and a stored entity's fields, can hold them too, at any depth.
  - As text, an object writes a collection in one of its fields as `collection` (ADR 0011).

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

- `cant run` can now read by index, as in `scores[-1]` and `prices["apples"]`, and change arrays and maps, as in `scores[0] := 10` and `delete prices.apples` (ADR 0021).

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
  - @dancrumb/cant-shared@0.21.0

## 0.20.0

### Minor Changes

- Add `cant::Conversion` (ADR 0045): `textToNumber(text, base?)`, which reads a number written in a base from 2 to 36, with an optional `-` and fraction, and raises `NotANumber` for anything else, and `numberToText(number, base?)`, which writes one. Base 10 is the default, and writes as `"${n}"` does. Every number written in any base reads back as itself: reading rounds the exact value once, and writing uses the fewest digits that read back. Either raises `InvalidBase` for a base that isn't a whole number from 2 to 36.

- Add `cant::Math` (ADR 0047): `PI` and `E`; `floor`, `ceil`, `trunc`, `round` and `isWhole`; `abs`, `sign`, and `min`, `max` and `sum` of a collection; `sqrt`, `exp` and `log`; `sin`, `cos`, `tan`, `asin`, `acos`, `atan` and `atan2`; and `random` and `randomWhole`. `round` rounds a tie away from zero, as the number is written, so `1.005` rounds to `1.01`. Results that aren't real numbers raise `NotARealNumber`. A `TestCase` takes a `seed`, for random numbers that are the same every run. The interpreter now reads top-level constants, so programs can use their own constants and `Math::PI`.

- Add `cant::Text` (ADR 0046): `length`, `split`, `trim`, `trimLeft`, `trimRight`, `slice`, `charAt` and `repeat`. A character is a Unicode code point, so an emoji counts as one, and positions work as array indexes do: from 0, negative from the end, and truncated towards zero. `charAt` gives `NOTHING` past either end, `slice` takes a position past an end as that end, and `split` with `""` gives each character.

- An action can leave an error to its caller by listing it in `raises` (ADR 0023). Using an unchecked result, or making a call on its own line, ends the action with an error it lists. This changes which programs are valid:

  - `passes` is gone. List every error an action can give in `raises`, which now also takes `@all`.
  - Using a result whose errors aren't listed, checked for or ignored is a compile-time error. Before, it compiled, and panicked if the result held an error.
  - `return` can give an unchecked result, when its errors are listed or ignored.
  - `ignore` lets a result be used without checking it, and the program panics if the result holds an error. It covers every result used inside its operand.

  The interpreter keeps an ignored result's error, rather than turning it into `NOTHING`, and runs deferred errors. The compiled program format is now 2, so programs built with an earlier version need building again.

- Run binary operators and member access (ADR 0019, ADR 0021, ADR 0027). The interpreter evaluates `==`, `!=`, `<`, `<=`, `>` and `>=`, arithmetic on numbers, dates and durations, `and` and `or`, which only evaluate their right when it decides the result, `orElse`, and `in` on arrays, sets and maps. Division by zero and a fractional modulo give `cant::Errors`' errors, as in constant expressions, and `arithmetic` is exported from `@dancrumb/cant-shared` so the compiler and the interpreter share one implementation. It reads an object's fields, a map's members and an error's `data`, as in `problem.data.reason`.

- Run `for` loops over arrays and sets (ADR 0007, ADR 0021). The loop's block runs once for each element, in order, skipping an array's empty slots. `break`, `continue` and `return` work as they do in a `while` loop.

- Run `while`, `break` and `continue` (ADR 0007). The interpreter checks a loop's condition before each pass. `break` ends the innermost loop, `continue` moves on to its next pass, and a `return` inside a loop ends the action.

- Use the number a `Start` trigger's action returns as the program's exit code (ADR 0048). `cant run` exits with it, and the interpreter's `run` gives it. It must be a whole number from -128 to 255, or the program panics, and a negative one counts back from 256, so -1 is 255. An action that returns `VOID` gives 0, and one that returns any other type is a compile-time error. With several `Start` triggers, the exit code is the first that isn't 0.

### Patch Changes

- Updated dependencies:
  - @dancrumb/cant-shared@0.20.0

## 0.19.0

### Minor Changes

- Run arrays, sets, `if`, `instanceOf` and prefix operators (ADR 0021, ADR 0033, ADR 0019). The interpreter holds arrays, with their empty slots, and sets, makes them from literals, passes them to native code as an `Array` and a `Set`, and takes an `Array`, a `Set` or a `Map` back, so `IO::read()` gives its bytes. It runs `if` and `else`, checks a value with `instanceOf` against a base type, `UNKNOWN`, `ERROR`, a declared error, model or enum, an optional or a collection, and applies `-`, `!`, `isEmpty` and `ignore`. A collection is converted to text as its elements joined with `", "`, and an error, once narrowed, as its name and its data, so `"OOPS: ${problem}"` writes `OOPS: StreamError: reason: …`.

- Add `IO::readline(stream?: ReadStream := @stdin): TEXT? raises StreamError` (ADR 0042). It reads the next line of a stream, decoded as UTF-8, without its `\n` or `\r\n`, and returns as soon as the line ends, so an interactive program can read answers as they are typed. It takes only the line from the stream, leaving the rest for later reads, and gives `NOTHING` once the stream has ended. A `FILE` gives its first line.

### Patch Changes

- Updated dependencies:
  - @dancrumb/cant-shared@0.19.0

## 0.18.0

### Minor Changes

- Add `cant::Console`, the standard library module for logging (ADR 0044). The compiler ships `stdlib/Console.cant`, which declares `LogLevel` (`Error`, `Warn`, `Info`, `Debug`, `Trace`), an action for each level, `error`, `warn`, `info`, `debug` and `trace`, each taking `message: TEXT` and `data?: {UNKNOWN}`, and `log`, which also takes `level?: LogLevel := LogLevel.Info`. The interpreter implements them: each call writes one line to the program's `@stderr`, the level padded to five characters, the message, and the data's members as text, two spaces after it, and never raises, dropping a line it can't write. The interpreter also evaluates map literals, gives maps to native code as a `Map`, and converts them to text, and gives standard library actions the program's streams in their context.

- Run object values and model construction (ADR 0027, ADR 0039). The interpreter evaluates object values, and makes an object value given where a model is expected into an object of that model: it takes the members it is given, then works out each missing field's default in the order the compiler gives, so that a default can use the model's other fields, and orders the members as the model's fields. An optional field with no value is left out, and a required field with no value panics. So a program can pass `{ … }` for a model, such as in a trigger's `arguments`, to `cant run`.

- Let an object of a named model be given where a `{UNKNOWN}` is expected (ADR 0027), such as `Console::warn(message := "Low", data := disk)`. It is given as a copy: a new map of the object's fields that have values, so a change made through the map never reaches the object. It still can't be given for a map of any other type. A compiled program records the copy as a new `copyToMap` expression (ADR 0039), which the interpreter evaluates.

### Patch Changes

- Updated dependencies:
  - @dancrumb/cant-shared@0.18.0

## 0.17.0

### Patch Changes

- Updated dependencies:
  - @dancrumb/cant-shared@0.17.0

## 0.16.0

### Minor Changes

- Run programs (ADR 0039). The interpreter exports `run(program, { root, sourceMap })`, which runs a compiled program's `Start` triggers, with their arguments, and `Panic`. This first version runs actions with bodies and the standard library's actions, with arguments, defaults, locals, `return`, and strings with interpolations, and gives `@stdin`, `@stdout`, `@stderr` and `@now`; anything else panics, saying the interpreter can't run it yet. The `cant` command moves to a new package, `@dancrumb/cant`, which depends on the compiler and the interpreter, and gains `cant version`, which prints Cant's version, and `cant run`, which runs an entry `.cant` file, compiling it first, or a compiled program from `cant build`, and reports a panic with its source as a diagnostic is. The compiler no longer provides the `cant` binary: install `@dancrumb/cant` for it.

### Patch Changes

- Updated dependencies:
  - @dancrumb/cant-shared@0.16.0

## 0.15.0

### Minor Changes

- Implement the standard library's actions in the interpreter (ADRs 0021, 0026, 0036, 0042). The interpreter exports `STANDARD_ACTIONS`, the implementation of every `cant::IO`, `cant::Collections` and `cant::Time` action, by the symbol a compiled program names it with, such as `cant::IO#write`, each called with its arguments and context as ADR 0036 describes. `cant::IO` writes UTF-8 to and reads bytes from the standard streams and `FILE`s, raising `StreamError`; `cant::Collections` changes and compares sets with Cant's equality and converts members to text as the language does; and `cant::Time` does calendar moves in IANA time zones with date-fns, formats at `Intl`'s medium length, and parses `DATE_TIME` text. The native API, `@dancrumb/cant-native`, with `CantError`, `CantDuration` and `CantFile`, is a private package for now, bundled into the interpreter. `@dancrumb/cant-shared` exports `isDateTimeText`, which the parser now uses to check `DATE_TIME` literals.

### Patch Changes

- refactor: get rid of single-line blocks

- Updated dependencies:
  - @dancrumb/cant-shared@0.15.0

## 0.14.0

### Patch Changes

- Updated dependencies:
  - @dancrumb/cant-shared@0.14.0

## 0.13.0

### Patch Changes

- Updated dependencies:
  - @dancrumb/cant-shared@0.13.0

## 0.12.0

### Patch Changes

- Updated dependencies:
  - @dancrumb/cant-shared@0.12.0

## 0.11.0

### Patch Changes

- Updated dependencies:
  - @dancrumb/cant-shared@0.11.0

## 0.10.3

## 0.10.2

## 0.10.1

### Patch Changes

- initial publish of some packages

## 0.10.0

### Patch Changes

- Updated dependencies:
  - @dancrumb/cant-shared@0.10.0

## 0.9.0

### Patch Changes

- Updated dependencies:
  - @dancrumb/cant-shared@0.9.0

## 0.8.0

### Patch Changes

- Updated dependencies:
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
