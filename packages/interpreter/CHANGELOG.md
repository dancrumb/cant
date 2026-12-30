# @dancrumb/cant-interpreter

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
