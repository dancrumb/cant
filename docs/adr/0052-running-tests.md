# 0052. Running tests

- **Status:** Accepted
- **Date:** 2026-12-30

## Context

[ADR 0037](0037-test-case-trigger-source.md) defines test cases: triggers on the `TestCase` source, with an `assertions` block. It says when one passes, gives each its own empty storage, and leaves how tests are chosen, and the format of the report, to the interpreter. The compiler checks test cases, but nothing runs them.

Other records settle more of it, or leave parts open:

- `cant test` takes an entry module or a compiled program, as `cant run` does ([ADR 0039](0039-compiled-programs.md)).
- A test run never uses a program's data stores ([ADR 0050](0050-data-stores.md)).
- [ADR 0049](0049-secrets.md) left open how a test case replaces a secrets store. Reading the real secrets would mean that tests need credentials, and could reach real services with them.
- [ADR 0040](0040-standard-streams.md) left open whether a test case has standard streams of its own. If every test case wrote straight to the terminal, its output would be mixed with the report.

## Decision

`cant test` runs the test cases of one or more programs, and reports which passed.

```sh
cant test                                # every *.test.cant file under this directory
cant test billing                        # every *.test.cant file under billing
cant test invoices.test.cant             # one program
cant test --name "expired card"          # only the test cases with this in their name
```

### Choosing test cases

- **A file** is the entry module of a program, whatever its name, or a compiled program. `cant test` runs the test cases that the entry module declares, since triggers in imported modules never take effect ([ADR 0006](0006-imports.md)).
- **A directory** stands for every file under it whose name ends in `.test.cant`, each of which is a program of its own. Directories called `node_modules`, and those whose names start with `.`, are skipped.
- **With no argument**, it uses the current directory.
- **`--name <text>`** runs only the test cases whose name contains the text, matching case.
- **`--root <directory>`** names the program's root when running a compiled program, as for `cant run`.

`.test.cant` is only how `cant test` finds files. The language gives the name no meaning, and test cases can be in any entry module.

### Running them

Test cases run one at a time: file by file, in order of path, and in the order they are written in each. [ADR 0037](0037-test-case-trigger-source.md) promises no order, so a test case still can't depend on it, and a later version may run several at once.

- **Other triggers** don't run. A program with a trigger on a source that the interpreter can't run yet can still be tested.
- **A panic** ends only the test case it happens in, which fails. The rest still run.
- **A program with compile-time errors** has its problems reported, as `cant check` does, and none of its test cases run. Other files' still do.

### Standard streams

Each test case has its own streams:

- **`@stdin`** is empty, so a test never waits for someone to type.
- **`@stdout` and `@stderr`** are captured. What a test case wrote is shown with its failure, and dropped if it passes.

This covers what goes through `cant::IO` ([ADR 0042](0042-io.md)) and `cant::Console` ([ADR 0044](0044-console.md)). What native code writes to the process's own streams isn't captured.

### Secrets

A test run reads no secrets, and never loads a secrets store. Instead, `TestCase` has another optional parameter, `secrets`, an object value that gives the secrets the test case needs:

```cant
trigger ChargeCard on TestCase
    parameters
        name := "charges a card"
        secrets := {
            API_KEY := "test-key",
            DB_LOGIN := { user := "ada", password := "not-a-real-one" },
        }
    arguments
        amount := 100
```

- **Names.** Each member is the name of a secret that a module of the program declares. A name that no secret has is a compile-time error. If several modules declare a secret with that name, all of them get the value.
- **Values.** Each value must have the secret's type: a `TEXT`, or an object that fits its model. It is written as a value, not as JSON.
- **Constant.** Like every source parameter, `secrets` must be a constant expression ([ADR 0025](0025-trigger-sources.md)). An array of constant expressions is one ([ADR 0054](0054-read-only-values.md)), so a secret whose model holds collections can be given.
- **Shared.** The whole object, or any value in it, can be a top-level constant ([ADR 0034](0034-top-level-constants.md)), including one imported from another module (below). It is checked just as an object written in place is.
- **Left out.** A secret that isn't given is no problem until the test case reveals it. `reveal` then panics, naming the secret, so the test case fails.

Test cases that need the same secrets can share a constant:

```cant
const TEST_SECRETS := {
    API_KEY := "test-key",
    DB_LOGIN := { user := "ada", password := "not-a-real-one" },
}

trigger ChargeCard on TestCase
    parameters
        name := "charges a card"
        secrets := TEST_SECRETS
    arguments
        amount := 100

trigger RefundCard on TestCase
    parameters
        name := "refunds a card"
        secrets := TEST_SECRETS
    arguments
        amount := 100
```

These values are in the source and in the compiled program, so they must never be real secrets.

### The report

The report goes to standard output, grouped by file:

```text
invoices.test.cant
  ✓ totals the line items on an invoice
  ✗ declines an expired card
      invoices.test.cant:24:9: assertion failed: the card is declined
         |
      24 |         @error instanceOf PaymentDeclined, "the card is declined"
         |         ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
      output:
        Charging tok_expired

1 passed, 1 failed
```

A failure says which of these happened, and where:

| Why it failed | What is reported |
| --- | --- |
| An assertion was `false` | The assertion's message |
| The program panicked, in the action or an assertion | The panic, with the message of a failing `assert` if it has one |
| The action ended with an error that no assertion uses | The error's name, and its `data` |
| The `auth` rule was `false` | That the subject wasn't allowed to run the action |

The line of source is shown when there is a source map, as for a panic in `cant run`. Compile-time errors go to standard error. The report is coloured only when it is written to a terminal and `NO_COLOR` isn't set.

### Exit codes

| Code | When |
| --- | --- |
| 0 | At least one test case ran, and all of them passed |
| 1 | A test case failed, a program has compile-time errors, or no test case was found |
| 2 | A file or directory can't be read |

If both 1 and 2 apply, it exits with 2, as `cant check` does. Finding no test case is a failure, so that a mistyped path or `--name` in a CI job doesn't look like a pass.

### What the interpreter needs first

These are already decided, but don't run yet, and test cases depend on them: `raise` and `assert` ([ADR 0023](0023-error-handling.md)), `@subject` and `auth` for a test case's subject ([ADR 0037](0037-test-case-trigger-source.md)), and an in-memory store that keeps every entity in a test run ([ADR 0050](0050-data-stores.md)).

A compiled trigger gains `secrets`, so `COMPILED_FORMAT` becomes 5.

## Deferred

- **Time limits.** A test case that never ends hangs the run, and has to be stopped by hand or by the CI job.
- **Running several at once**, within a file or across files.
- **Checking output.** An assertion can't read what the action wrote, and a test case can't give its action any input.
- **Reports for tools**, such as JUnit XML or JSON.
- **Watching** files, and running tests again when they change.
- **Running tests from an editor.**

## Consequences

- `cant test` with no arguments runs a whole project's tests, as long as their files end in `.test.cant`. A test case in any other file runs only when that file is named, so it can be missed.
- Tests need no database, credentials or environment variables, and can't reach a real service with a real secret by accident.
- A test case that reveals a secret has to give a value for it, which shows what the action depends on, and test cases that need the same ones can share a constant. A constant shared by several programs can only name secrets that all of them declare, since any other name is an error.
- Someone could paste a real secret into `secrets`. Nothing in the language can tell.
- Passing tests are quiet, and a failing one shows what it wrote next to why it failed.
- Running one at a time keeps output, and the state of native modules, easy to follow. The cost is that a large set of tests takes longer.
- Programs built with an earlier version need building again.
