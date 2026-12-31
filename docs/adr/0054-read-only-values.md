# 0054. Read-only values and constant collections

- **Status:** Accepted
- **Date:** 2026-12-31

## Context

A name always holds the same value ([ADR 0030](0030-mutability.md)), but what is inside a collection or an object can change, and every name that holds it sees the change ([ADR 0021](0021-collections.md), [ADR 0027](0027-object-shapes.md)). A program has no way to say that something won't, or mustn't, be changed.

Constants are where this matters most:

- **A constant couldn't hold a collection.** Its contents could be changed, so one action could change what every other action sees. A program that needed a fixed list had to build it in an action, and a test case couldn't give a value to a secret whose model needs an array ([ADR 0052](0052-running-tests.md)).
- **A constant could hold an object,** which avoided the same problem by giving a new object each time it was used. So `defaults == defaults` was `false`, and a change made to a constant was quietly lost.

C keeps two ideas apart: a pointer that can't be given another address (`int *const p`), and a pointer that its data can't be changed through (`const int *p`). Every name in Cant is already the first. This record adds the second.

## Decision

The grammar below uses ISO/IEC 14977 EBNF, following the conventions of [ADR 0007](0007-actions.md).

### The `readonly` type

`readonly` before a type means that the value can't be changed through whatever has that type:

```cant
action Report(regions: readonly [TEXT]): VOID
    body
        for region in regions          // valid
            Print(line := region)
        regions[0] := "eu"             // compile-time error
```

```ebnf
TypeRef       = … | ReadOnlyType ;
ReadOnlyType  = ReadOnlyKeyword, TypeRef ;
```

It can be written wherever a type can, such as for a parameter, a return type, a field or an element. It applies to arrays, maps, sets, models and `UNKNOWN`. Any other type has nothing inside it to change, or isn't covered (see [How far it goes](#how-far-it-goes)), so writing `readonly` before one is a compile-time error.

Through a `readonly` value, a program can't:

- assign to an element, a member or a field;
- `delete` one;
- pass it to something that could change it, such as `add` and `remove` from `cant::Collections`.

Each is a compile-time error. An object value or a collection given where a `readonly` type is expected can hold `readonly` values, as in `{ name := "Core", members := regions }` for a `readonly Team`. Everything that only reads still works: members and indexes, `for`, `in`, `==`, `isEmpty` and converting to text.

### Passing values

- **A value that can be changed can be used where a `readonly` one is expected.** So `Report` above takes any `[TEXT]`.
- **A `readonly` value can't be used where one that can be changed is expected.** There is no way to convert one, unlike a cast in C. A program that needs one it can change makes a copy (below).
- **What a collection holds must be as changeable as its type says.** A `[[TEXT]]` can't be used where a `[readonly [TEXT]]` is expected, since a `readonly [TEXT]` could then be put in it, and changed by whoever else holds it. It is a compile-time error, unless nothing else can hold the outer collection, because it is written in place, as in `[names]`, or is a copy (below). A `readonly [readonly [TEXT]]` takes any `[[TEXT]]`, since nothing can be put in it. The same goes for an object written without a model: one that holds a `[TEXT]` can't be used as a model whose field is a `readonly [TEXT]`. The same goes for maps, sets and objects without a model. [ADR 0055](0055-collections-of-wider-types.md) extends this rule to every wider type.

`readonly` is about the reference, not the value. If another name holds the same collection without `readonly`, it can still be changed through that name, and the change is seen through both.

A name given a `readonly` value has a `readonly` type, so `mine := regions` can't be used to get around it.

### How far it goes

`readonly` covers everything inside the value. Anything read out of it that could be changed is `readonly` too:

```cant
action First(teams: readonly [Team]): VOID
    body
        for team in teams
            team.name := "Core"        // compile-time error: team is a readonly Team
            team.members[0] := ada     // compile-time error
```

It stops at entities. An entity stands for something stored, which is changed with `update` whoever holds it ([ADR 0051](0051-storing-and-finding-entities.md)), so an entity read from a `readonly [User]` is an ordinary `User`.

### `UNKNOWN`

If a `readonly` value could be used as an `UNKNOWN`, `instanceOf` could narrow it to a type that can be changed ([ADR 0033](0033-unknown-type.md)). So it can only be used as a `readonly UNKNOWN`, or as an element of a `readonly {UNKNOWN}` or the like. Narrowing keeps `readonly`: after `value instanceOf [TEXT]`, a `readonly UNKNOWN` is a `readonly [TEXT]`.

Whether something is `readonly` is only known to the compiler, so `instanceOf readonly [TEXT]` is a compile-time error.

A `readonly` object of a named model can be used where a `readonly {UNKNOWN}` is expected, but not where a `{UNKNOWN}` is. The copy that would be made is shallow ([ADR 0027](0027-object-shapes.md)), so the collections inside it could be changed.

### Constants

An array, map or set value is a constant expression when every element or member is one, so a constant can hold a collection:

```cant
const regions := ["eu", "us"]
const limits: {NUMBER} := { eu := 100, us := 250 }
const retryPolicy: RetryPolicy := { attempts := 3, backoffSeconds := 2 }
```

- **Always read-only.** A constant that holds a collection or an object is `readonly`, whether or not its declared type says so. `regions` above is a `readonly [TEXT]`.
- **One value.** Every use of a constant gives the same collection or object, including where another constant holds it. Nothing can change it, so it can be shared by actions that run at the same time, and `regions == regions` is `true`. Before, each use of a constant object gave a new one ([ADR 0023](0023-error-handling.md)). A default that only a running program can work out, such as `@now`, is worked out the first time the constant is used.
- **Sets.** Equal elements of a constant set are kept once, as they are in any set.
- **Enums.** A base value given where the declared type has an enum is converted by the compiler, so one that isn't a member is a compile-time error ([ADR 0013](0013-enums.md)). The same goes for the values in a test case's `subject` and `secrets`.
- **Values written in place.** `["eu", "us"]` in an action's body still makes a new array each time it runs, which can be changed. A name that holds it isn't a constant expression, as before.
- **Source parameters.** They must be constant expressions ([ADR 0025](0025-trigger-sources.md)), so they can now hold collections. A test case can give a `subject` or a secret whose model needs one ([ADR 0037](0037-test-case-trigger-source.md), [ADR 0052](0052-running-tests.md)).

### Copies

A new action in `cant::Collections` gives a copy that can be changed:

```cant
export action copy<T>(value: readonly T): T
```

```cant
mine := Collections::copy(regions)
mine[2] := "ap"                        // regions still has two elements
```

It takes a collection, an object or an `UNKNOWN`, and copies everything inside it, except entities and files, which the copy shares. If it only copied the outer collection, what is inside would still be `readonly`.

`create` and `update` also take `readonly` values for an entity's fields. They copy what they are given, so a stored entity never holds part of a constant.

### The standard library

Every action that only reads a collection takes it as `readonly`:

```cant
export action length<T>(coll: readonly Collection<T>): NUMBER
export action concat<C: Collection>(src: readonly C, tgt: readonly C): C
export action values<T>(map: readonly {T}): [T]
export action isSubset<T>(subset: readonly SET(T), superset: readonly SET(T)): BOOLEAN
```

The same goes for `size`, `join`, `keys`, `intersect`, `difference`, and the `data` of `cant::Console`'s actions ([ADR 0044](0044-console.md)). `add` and `remove` still need a set that can be changed, and what they are given must fit the set's own element type, so a `readonly` value can't be put in a `SET([TEXT])`.

When a `readonly` collection is given for a type parameter ([ADR 0043](0043-standard-library-generics.md)), its elements are `readonly` too. So `values` of a `readonly {Team}` gives a `[readonly Team]`: a new array that can be changed, of teams that can't. `copy` is the exception: since it copies everything inside too, nothing in its result is `readonly`.

### Native code

Native code is given a copy of a `readonly` value, since JavaScript can't stop a `Map` or a `Set` from being changed. This is an exception to passing values by reference ([ADR 0036](0036-native-modules.md)). In TypeScript, the types of such parameters are `readonly T[]`, `ReadonlyMap` and `ReadonlySet`.

### Keywords

`readonly` is only special where a type is expected and another type follows it. It can still be used as a name.

## Deferred

- **Values that nothing can change.** `readonly` doesn't promise that a value never changes, only that it won't change through this reference. Only a constant's value never changes.
- **Reading from a constant in a constant expression,** such as `limits.eu` in a source's parameter, or in another constant. For now, it is a compile-time error. A member of a constant object, such as `retryPolicy.attempts`, can be read, as before.
- **`readonly` by default.** Parameters could be `readonly` unless they say otherwise, but that would change every action that changes its parameters.
- **Keeping the caller's type.** An action that returns part of what it is given has to choose whether that is `readonly`. Only the standard library's generic actions can follow what they are given.

## Consequences

- A constant can hold a list, a map or a set, so programs can keep fixed data and settings in one place, and test cases can share them.
- All constants follow one rule, and no state is shared between triggers, even when requests overlap ([ADR 0053](0053-http-requests.md)).
- An action's signature can say that it won't change what it is given, and the compiler checks it.
- `readonly` spreads. An action that only reads a collection but doesn't say so can't be given a constant, so shared code should use it wherever it can.
- Some programs stop compiling. An action that takes a constant object has to mark that parameter `readonly`, or be given a copy, where before it got a new object.
- Two uses of a constant object are now equal, where before they weren't.
- Copying a large `readonly` value for each native call takes time that passing it by reference doesn't.
- The compiled program has to hold constant collections and `readonly` types, so its format changes ([ADR 0039](0039-compiled-programs.md)).
