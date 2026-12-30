# 0048. Exit codes

- **Status:** Accepted
- **Date:** 2026-12-29

## Context

A program that is run as a process ends with an exit code, which tells whatever ran it, such as a shell or a script, how it went. By convention, 0 means that it succeeded, and any other number that it didn't.

`cant run` exits with 1 when a program panics, but a program has no way to choose its exit code. A `Start` trigger's action can return a value ([ADR 0007](0007-actions.md), [ADR 0025](0025-trigger-sources.md)), but nothing uses it, so an action that returns 1 to report a failure still exits with 0.

Operating systems limit exit codes. On Linux and macOS, only the lowest 8 bits are kept, so 256 becomes 0, and -1 becomes 255.

## Decision

The value that a `Start` trigger's action returns gives the program's exit code:

```cant
action Main(): NUMBER
    body
        return 3

trigger Main on Start   // the program exits with 3
```

- **The return type** must be `NUMBER` or `VOID`. A `Start` trigger whose action returns anything else, including `NUMBER?`, is a compile-time error.
- **A `NUMBER`** is the exit code, and so is an enum value whose member's value is a `NUMBER` ([ADR 0013](0013-enums.md)). It must be a whole number from -128 to 255. Any other number panics, rather than being cut down to fit, since that could turn a failure, such as 256, into 0.
- **A negative number** counts back from 256, as operating systems take it, so -1 is 255.
- **`VOID`** gives 0.
- **Several `Start` triggers.** They all run, one after another, whatever the ones before them return. The program's exit code is the first that isn't 0, or 0 if they all are.
- **Errors and panics.** A program that panics, or whose `Start` trigger's action ends with an error, exits with 1, whatever its other triggers returned.

`cant run` ([ADR 0039](0039-compiled-programs.md)) exits with the program's exit code. As before, it exits with 1 if the program has compile-time errors, and with 2 if the file can't be read.

Only `Start` triggers give an exit code. What other sources do with the value an action returns is up to each source.

## Consequences

- A program can report how it went to the shell or script that ran it, by returning a number.
- An action that returns a `NUMBER` for another reason sets the exit code when a `Start` trigger runs it. To avoid that, the trigger has to run an action that calls it and returns nothing.
- A mistake such as returning `"1"` is found when the program is compiled, rather than quietly exiting with 0. The cost is that an action that returns another type, such as one that other actions also call, needs a wrapper before a `Start` trigger can run it.
- 1 and 2 have meanings of their own to `cant run`, so a program that returns either can't be told apart, by its exit code alone, from one that panicked or couldn't be read.
- A number out of range is only found when the program runs, not when it is compiled.
