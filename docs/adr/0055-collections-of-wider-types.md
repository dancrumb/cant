# 0055. Using collections as wider types

- **Status:** Accepted
- **Date:** 2026-12-31

## Context

A type is **wider** than another when it allows every value the other does, and more. `UNKNOWN` is wider than `TEXT`, and `TEXT` is wider than an enum of `TEXT` values. A `TEXT` can always be used where an `UNKNOWN` is expected ([ADR 0033](0033-unknown-type.md)), since whoever is given it only reads it.

Until now, the same has gone for what is inside a collection: a `[TEXT]` can be used where a `[UNKNOWN]` is expected. But collections are passed by reference and can be changed ([ADR 0021](0021-collections.md)), so an action can put a value in the caller's array that the caller's type doesn't allow:

```cant
action Put(values: [UNKNOWN]): VOID
    body
        values[0] := 5

words := ["a"]
Put(values := words)
words[0]                    // a TEXT? to the compiler, but it holds a NUMBER
```

Nothing reports this. The program carries on with a `NUMBER` that it treats as `TEXT`. The same happens with:

- a list of one enum given as a `[TEXT]`, or as a list of an enum with more values;
- a `SET(TEXT)` given as a `SET(UNKNOWN)`, and given to `add`;
- a list inside another, such as a `[[TEXT]]` given as a `[[UNKNOWN]]`;
- a named object, such as `{ value := "a" }`, given as a model whose `value` is an `UNKNOWN` ([ADR 0027](0027-object-shapes.md));
- a list of named objects that all have a `nickname`, given as a list of a model whose `nickname` is optional, which can then hold one without it;
- a `[TEXT]` used as an `UNKNOWN`, and then narrowed with `instanceOf [UNKNOWN]`.

[ADR 0054](0054-read-only-values.md#passing-values) already closes the same gap for `readonly`: a `[[TEXT]]` can't be used as a `[readonly [TEXT]]`, unless nothing else can hold it.

## Decision

### The rule

**Whatever could be put into a collection must fit the type of everyone who holds it.** So a collection can be used as one with a wider element type only if one of these is true:

- **It is taken as `readonly`,** so nothing can be put into it.
- **Nothing else holds it,** because it is written in place or is a copy, as in ADR 0054.

Otherwise, it is a compile-time error:

```cant
action Put(values: [UNKNOWN]): VOID
    body
        // ...

action Show(values: readonly [UNKNOWN]): VOID
    body
        // ...

words := ["a"]
Put(values := words)                           // compile-time error
Put(values := ["a"])                           // valid: written in place
Put(values := Collections::copy(words))        // valid: a copy
Show(values := words)                          // valid: Show can't change it
```

The error says why, and suggests `readonly` or `Collections::copy`:

> The argument for values must be [UNKNOWN], but this is [TEXT]. A value that isn't TEXT could be put in it. Take it as readonly [UNKNOWN], or give a copy, made with Collections::copy.

The rule applies wherever a value is given for a type: arguments, returned values, elements, members and fields. It applies to arrays, sets and maps, at every level. A `[[TEXT]]` can't be used as a `[[UNKNOWN]]`, and nor can `[words]`, since the outer array is written in place but `words` isn't.

### Enums

Enums are compatible by their values ([ADR 0013](0013-enums.md)), and that doesn't change for a single value. For what is inside a collection:

- Two enums with the same values can still be used for each other.
- A list of an enum can't be used as a `[TEXT]`, or as a list of an enum with more values, unless one of the exceptions above applies.

### Objects

An object written without a model shares its fields with the model it is given as ([ADR 0027](0027-object-shapes.md#anonymous-models)), so the rule applies to each field that it was written with:

```cant
model Box
    value: UNKNOWN

action Fill(box: Box): VOID
    body
        box.value := 5

mine := { value := "a" }
Fill(box := mine)                              // compile-time error: value is a TEXT
Fill(box := { value := "a" })                  // valid: written in place
```

A field that is optional in the model, but was given a value, isn't wider for that reason. Clearing it only clears it as that model, so the object always keeps a value.

A named list of objects can still be given as a list of a model, as long as every object of the model would fit the list. A new `Team` could be put in it, so each field that the list's objects have must always have a value in a `Team`:

```cant
model Team
    name: TEXT
    lead?: TEXT

action Add(teams: [Team]): VOID
    body
        // ...

teams := [{ name := "Core" }]
Add(teams := teams)                            // valid: every Team has a name

led := [{ name := "Core", lead := "Ada" }]
Add(teams := led)                              // compile-time error: a Team may have no lead
```

This goes one collection deep. If a list of objects is inside another collection or a named object, as in `group := { teams := teams }`, `group` can't be given as a model whose `teams` is a `[Team]`. Another `[Team]` could be put in it, and whoever holds `group` could then put an object in that array that isn't a `Team`. `{ teams := teams }`, written in place, can be given.

An object given as a map is a copy, so its own fields can be of a narrower type. The copy is shallow, so the rule still applies to a collection inside it.

### `instanceOf`

An `UNKNOWN` doesn't say what type its other holders have, so narrowing it to a collection gives a `readonly` one:

```cant
action Describe(value: UNKNOWN): VOID
    body
        if value instanceOf [TEXT]
            value[0] := "x"                    // compile-time error: value is a readonly [TEXT]
            mine := Collections::copy(value)   // a [TEXT] that can be changed
```

Narrowing to a model, an entity or a base type is unchanged. A model's fields have the types it declares, whoever holds the object.

An empty collection fits any collection type of its kind, so `[] instanceOf [TEXT]` is `true`. [ADR 0033](0033-unknown-type.md) said it was `false`, but a collection doesn't remember an element type, so one that has been emptied couldn't be told apart.

### What doesn't change

- Any single value can still be used as a wider type.
- The empty collections `[]`, `{}` and `SET()` can still be used as any collection of their kind.
- The actions of `cant::Collections` and `cant::Console` that only read a collection take it as `readonly`, so they still take any.
- `create` and `update` copy what they are given ([ADR 0054](0054-read-only-values.md#copies)), so a field of an entity can be given a narrower collection.

## Alternatives

- **Check when the program runs.** Each collection would remember its element type, and refuse any other value. The mistake would then be a panic in the action that was given the collection, though the cause is in the caller.
- **Copy the collection when it is given as a wider type.** The program would keep working, but changes would be lost without any sign of it, and whether a collection is shared would depend on the types.
- **Leave it.** Reading would stay as simple as it is now, but a value's type could be wrong anywhere that a collection has been passed.

## Deferred

- **Narrowed collections that others change.** After `value instanceOf [TEXT]`, someone who holds the same array as a `[UNKNOWN]` can still put a `NUMBER` in it. The narrowed name then has the wrong type, as it does today. Closing this needs collections that remember their element type.
- **Giving a local a type.** A program can't write `values: [UNKNOWN] := ["a"]`, so a list that is meant to hold anything has to be made by an action that returns `[UNKNOWN]`, or be copied each time it is given.

## Consequences

- What a collection holds always fits its type, apart from the case deferred above. An action can't change its caller's collection in a way that the caller's code doesn't expect.
- `readonly` and wider types follow one rule, with the same two exceptions and the same fix.
- Some programs stop compiling. An action that only reads a `[UNKNOWN]` should take it as `readonly`, which also lets it take constants. A caller that can't change the action gives a copy.
- An action that changes a collection it finds in an `UNKNOWN` has to copy it, so it can't change its caller's.
- A list of enum values has to be copied before it is given to an action that takes a `[TEXT]` and doesn't mark it `readonly`.
- Nothing changes when a program runs, or in the compiled program's format ([ADR 0039](0039-compiled-programs.md)).
