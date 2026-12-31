# 0023. Error handling

- **Status:** Accepted
- **Date:** 2026-11-15

## Context

Several ADRs say that something is an error at runtime, and leave what happens then to an ADR on error handling:

- A value that fails the runtime check when it is converted to an enum ([ADR 0013](0013-enums.md)).
- A facet that cannot be derived, such as an entity whose `@id` no longer exists ([ADR 0017](0017-faceted-types.md)).
- Division or modulo by zero, and a fractional operand to `%` ([ADR 0019](0019-operators.md)).
- Assigning to a negative index before the start of an array ([ADR 0021](0021-collections.md)).
- A default value that cannot be worked out when an object is created, and deleting a required field or assigning to a missing field when the field is named by an expression ([ADR 0027](0027-object-shapes.md)).

[ADR 0010](0010-security.md) leaves how a refused `auth` rule is reported, such as with an HTTP 401 or 403, to the interpreter. The source EBNF has an `assert` expression.

## Decision

Error handling in Cant combines checked exceptions with an error return type. It covers what can only go wrong at runtime:

- Values that might be missing are optionals, not errors, and must be checked before use ([ADR 0014](0014-optionals.md), [ADR 0016](0016-handling-optional-values.md)). Reading outside an array or a missing map member gives an empty optional, not an error ([ADR 0021](0021-collections.md)).
- Mistakes the compiler can find, such as mixing types or using an unchecked optional, are compile-time errors.

### The error return type

An action can declare that it can return an error. Its return type is then an **error return type**, which has two types: an **error type** and a **value type**. A value of an error return type holds exactly one value, which is either an error of the error type or a value of the value type, never both and never neither.

As with checked exceptions, the errors an action can return are part of its signature, so callers can see them. After its return type, an action can have a `raises` clause, a comma-separated list of every error its callers might get from it. The errors can be in other namespaces:

```ebnf
ActionSignature = Identifier, "(", [ParameterList], ")", ":", ReturnType, [RaisesClause] ;
RaisesClause    = RaisesKeyword, RaisedError, {",", RaisedError} ;
RaisedError     = ErrorName | "@all" ;
ErrorName       = Identifier | QualifiedIdentifier ;
```

```cant
action FindUser(email: TEXT): User raises UserNotFound, AccountLocked
    body
        // ...

action Greet(email: TEXT): TEXT raises billing::PaymentDeclined, UserNotFound, AccountLocked
    body
        // ...
```

An error in the clause can reach the caller in three ways, which look the same to the caller:

- the action raises it itself, with `raise` (see Raising an error),
- the action defers it, by using a result that holds it without checking, or by making a call on its own line that gives it (see Deferring an error), or
- the action passes it along, with `pass` (see Passing an error).

`raises @all` means the action can give any error at all. The compiler does not work out a list of errors for it: to its callers, the action's result may hold any `ERROR`. The clause cannot list `ERROR`; `raises @all` is the only way to list every error. `@all` can be combined with named errors, as in `raises @all, UserNotFound`, which tells readers about them, but adds nothing for the compiler. Listing the same error twice, or `@all` twice, is a compile-time error.

`raises @all` is a convenience for the action that declares it. It does not reduce its callers' obligations: a caller handles its result like any other (see Unhandled errors). Because the result may hold any error, a caller can only defer it or pass it along if it has `raises @all` too, and checking every error needs `instanceOf ERROR`:

```cant
action Import(file: FILE): NUMBER raises @all
    body
        // ...

action ImportAndCount(file: FILE): NUMBER raises @all
    body
        return Import(file) + 1   // valid: ImportAndCount also raises @all

action ImportQuietly(file: FILE): VOID
    body
        ignore Import(file)       // valid: the error is ignored

action ImportOrZero(file: FILE): NUMBER
    body
        result := Import(file)
        if result instanceOf ERROR
            return 0
        return result             // valid: result is narrowed to NUMBER
```

An action with a `raises` clause has an error return type. Its error type is any of the errors in the clause, or any `ERROR` if it has `raises @all`, and its value type is the action's return type.

`raises` is only special in an action's signature, after the return type, and can be used as an identifier elsewhere.

### Errors

Errors are declared as top-level constructs, alongside actions, models and enums, with the `error` keyword:

```ebnf
ErrorDeclaration = ErrorKeyword, Identifier, [?indent?, ErrorData, ?dedent?] ;
ErrorData        = DataKeyword, ( Identifier | QualifiedIdentifier
                                | ?indent?, {Field | ?comment?}, ?dedent? ) ;
```

```cant
error UserNotFound

error AccountLocked
    data AccountLookup

error PaymentDeclined
    data
        reason: TEXT
        retryable?: BOOLEAN := false
```

An error has:

- a **name**, and
- an optional **`data`** model ([ADR 0027](0027-object-shapes.md)) that carries information about the error.

An error's name is a type name, so it must be unique among the type names in its namespace: an error and an enum, a model or an entity with the same name in the same namespace are a compile-time error ([ADR 0013](0013-enums.md), [ADR 0027](0027-object-shapes.md)).

The `data` model can be a named model, written after `data` on the same line, or an anonymous one. An anonymous `data` model lists its fields in an indented block under `data`, written as a model's fields are (`Field`, [ADR 0027](0027-object-shapes.md)), and is matched by structure like other anonymous models ([ADR 0027](0027-object-shapes.md)).

`error` is a keyword only where it starts a top-level declaration, followed by the error's name. Nothing else at the top level starts with a bare name, so this is never ambiguous, and `error` can be used as an identifier everywhere else: for example, as the name of an action or a variable. `data` is likewise only special inside an error's declaration.

### `ERROR`

`ERROR` is the type of all errors: every error is an `ERROR`. `ERROR` is written in upper case, like the base types ([ADR 0012](0012-base-types.md)), and like them is a keyword reserved everywhere.

### Where errors can be used

Although an error's name is a type name, neither an error type nor `ERROR` can be used as:

- an action's return type ([ADR 0007](0007-actions.md)),
- a parameter's type ([ADR 0020](0020-action-parameters.md)),
- a model field's type ([ADR 0027](0027-object-shapes.md)),
- a collection's element type ([ADR 0021](0021-collections.md)), or
- a value held by an `UNKNOWN` ([ADR 0033](0033-unknown-type.md)).

An error only reaches a caller inside an error return type, when an action declares that it can return that error.

Like other top-level declarations, an error can be exported from its module and imported into another ([ADR 0005](0005-module-namespaces.md), [ADR 0006](0006-imports.md)), so an action can declare that it returns an error defined in another namespace.

### Reading an error

An error that has a `data` model has a `data` field, which holds it. Once an identifier is narrowed to an error, the program reads `data` as a field, and can pass it on like any other model value. An error has no field for its name: a program finds out which error it has with `instanceOf`.

The type of `data` is fixed by the error's specific type. Once an identifier is narrowed to `PaymentDeclined`, `result.data` has the type of `PaymentDeclined`'s `data` model, so its fields can be read directly and are checked by the compiler. Reading `data` from an error that has no `data` model is a compile-time error. That includes `ERROR` itself: a value narrowed only to `ERROR`, not to a specific error, has no `data`, so a program narrows to the specific error first.

```cant
result := ChargeCard(invoice)
if result instanceOf PaymentDeclined
    LogDeclined(reason := result.data.reason)
    return "Payment declined: ${result.data.reason}"
```

### Raising an error

An action raises an error with a `raise` statement. `raise` is treated as equivalent to `return` ([ADR 0007](0007-actions.md)), except that the action's result holds the error instead of a value:

- It ends the action immediately, and nothing after it in the action runs.
- It can be used wherever `return` can, including inside loops and `if` blocks.
- Wherever the compiler checks that an action returns, a path that ends in `raise` counts as returning.
- Like `return`, `raise` is a keyword reserved everywhere.

`raise` is a statement, one of the statements of an action's body ([ADR 0007](0007-actions.md)). It can only be used in an action's body, not in an expression, a trigger's settings ([ADR 0009](0009-triggers.md)) or a model's default values ([ADR 0027](0027-object-shapes.md)).

```ebnf
RaiseStatement = RaiseKeyword, (Identifier | QualifiedIdentifier),
                 ["(", [ArgumentList], ")" | WithKeyword, Expression] ;
```

`raise` names the error, which can be in another namespace, and gives the error's `data` as arguments, written as in a call ([ADR 0020](0020-action-parameters.md)). The fields of the error's `data` model take the place of an action's parameters: each argument names a field, required fields must be given, optional fields can be left out and take their defaults ([ADR 0027](0027-object-shapes.md)), and the short forms of [ADR 0020](0020-action-parameters.md) apply. An error with no `data`, or whose `data` has no required fields, can be raised without the parentheses:

```cant
raise UserNotFound
raise PaymentDeclined(reason := "Card expired", retryable := false)
raise billing::PaymentDeclined(reason, retryable := false)
```

`raise … with` gives a model value as the error's whole `data`, if its type is consistent with the error's `data` model. The value is matched against the `data` model as an argument is matched against an action's parameter ([ADR 0020](0020-action-parameters.md), [ADR 0027](0027-object-shapes.md)): an anonymous model value is matched by structure, and a value of a named model matches a named `data` model by name and an anonymous `data` model by structure. A value of any other type is a compile-time error.

```cant
raise AccountLocked with lookup
raise AccountLocked with { email := email, attempts := 5 }
```

Arguments in parentheses always name the `data` model's fields, so `raise AccountLocked(lookup)` passes `lookup` as a field, by the short forms of [ADR 0020](0020-action-parameters.md), never as the whole `data`. `with` is only special after the error's name in a `raise` statement, and can be used as an identifier elsewhere.

An action can only raise errors listed in its `raises` clause. Raising any other error is a compile-time error. An action with `raises @all` can raise any error.

### Handling an error

A caller can give the result of an action with an error return type to an identifier, and check it with `instanceOf` ([ADR 0033](0033-unknown-type.md)) to find out whether it holds an error or a value:

```cant
action Welcome(email: TEXT): TEXT
    body
        result := FindUser(email)
        if result instanceOf UserNotFound
            return "No such user"
        if result instanceOf AccountLocked
            return "Your account is locked"
        return "Welcome, ${result.name}"   // valid: result is narrowed to User
```

- `result instanceOf UserNotFound` is `true` when `result` holds that error, and narrows `result` to it.
- `result instanceOf ERROR` is `true` when `result` holds any error.
- Once every error the action can return has been ruled out, the identifier is narrowed to the value type, here `User`.

The value type can be `VOID` ([ADR 0012](0012-base-types.md)). The result of an action declared `: VOID raises SaveFailed` holds either an error or no value at all. Unlike the result of an action that returns `VOID` and no errors, it can be assigned to an identifier, so that the program can check it, pass it or ignore it. Once every error has been ruled out there is nothing left to use, and using the result as a value, including after narrowing, is a compile-time error:

```cant
result := SaveInvoice(invoice)       // valid: SaveInvoice is VOID raises SaveFailed
if result instanceOf SaveFailed
    return "Could not save"
notice := "Saved: ${result}"         // compile-time error: result has no value to use
```

Since such a result cannot be used, one held in an identifier is handled by checking, passing or ignoring it (see Unhandled errors). To defer the errors of such an action, call it on its own line (see Deferring an error).

The value type can be an optional ([ADR 0014](0014-optionals.md)), as in an action declared `: User? raises UserNotFound`. Its result holds an error, a `User` or `NOTHING`. Once every error has been ruled out, the identifier is narrowed to `User?`, and the program then checks it with `isEmpty` as for any optional ([ADR 0016](0016-handling-optional-values.md)).

Narrowing follows the same rules as for `isEmpty` and other uses of `instanceOf` ([ADR 0016](0016-handling-optional-values.md)): it follows the logic of the whole condition, holds after an early return, and only narrows an identifier, not an expression such as a call.

Giving the result to an identifier does not use it, so holding an error in an identifier never panics. An identifier is the only place an unchecked result can be held, since an error type cannot be a parameter's or field's type. That includes built-in values, which are special identifiers ([ADR 0024](0024-built-in-values.md)), such as `@result`, which holds the unchecked result of a trigger's action.

A caller does not have to check. It can use the result as if it were a value, if it says what happens when the result holds an error instead: it defers the error to its own caller, or ignores it.

### Deferring an error

An action defers an error by listing it in its `raises` clause, and using a result that may hold it without checking:

```cant
action Welcome(email: TEXT): TEXT raises UserNotFound, AccountLocked
    body
        user := FindUser(email)
        return "Welcome, ${user.name}"   // if user holds an error, Welcome ends here with that error
```

Using a result means using its value in any way, such as in an operator, an interpolation, an argument or a member access, or returning it. What happens then depends on each error that the result may still hold, that is, each one that has not been ruled out by checking:

| The error is | When the result holds it |
| --- | --- |
| listed in the action's `raises` clause, or covered by its `raises @all` | The action ends at that point, as if it had passed the error along, and its caller gets the error |
| ignored, with `ignore` (see Ignoring an error) | The program panics |
| neither | This cannot happen: using the result is a compile-time error |

- **Ignoring wins.** An ignored error panics even if the action lists it, since `ignore` says so at the point of use, or where the result was made.
- **At the point of use.** Giving a result to an identifier does not use it, so it never ends the action. The program can still check the result with `instanceOf` first. An action that ends by deferring an error does nothing after that point, including the rest of the expression, and nothing it has already done is undone (see Panics).
- **Checking some errors.** A program can check for the errors it wants to handle, and defer the rest:

```cant
action Welcome(email: TEXT): TEXT raises AccountLocked
    body
        user := FindUser(email)
        if user instanceOf UserNotFound
            return "No such user"
        return "Welcome, ${user.name}"   // valid: only AccountLocked is left, and it is listed
```

- **Optional values.** `isEmpty` uses its operand, so once it has checked a result whose value type is an optional, the errors have been dealt with, and the check narrows the identifier as it does for any optional:

```cant
action ReadName(): TEXT raises IO::StreamError
    body
        name := IO::readline()     // a TEXT?, or a StreamError
        if isEmpty name            // if name holds StreamError, ReadName ends here with it
            return "Nobody"
        return name                // valid: name is narrowed to TEXT
```

- **Returning a result.** `return` uses its value like any other expression, so a result can be returned without checking it when every error it may hold is listed or ignored, as can an expression that uses one, such as `return FindUser(email).name`.
- **A call on its own line.** A call whose result is not assigned or used defers the errors that the action lists, and ignores any others (see Ignoring an error). The keywords that store entities are stricter ([ADR 0051](0051-storing-and-finding-entities.md)). So an action that lists an error never loses it by accident, and one that returns `VOID` can have its errors deferred. `ignore` before the call ignores them all:

```cant
action Checkout(invoice: Invoice): VOID raises SaveFailed
    body
        SaveInvoice(invoice)          // if it gives SaveFailed, Checkout ends here with that error
        SendReceipt(invoice)          // its errors aren't listed, so they are ignored
        ignore SaveInvoice(invoice)   // ignored, even though SaveFailed is listed
```

- **Defaults of parameters.** A parameter's default is worked out as part of its action, so it can defer the errors in that action's `raises` clause.

Only an action has a `raises` clause, so nothing outside one can defer an error:

- **A trigger's settings**, such as its `arguments` and `auth`, and a **top-level constant** must ignore an error to use a result that may hold it.
- **A model field's default** that uses a result holding an error can't be worked out, which raises `DefaultUnavailable` (see Built-in errors), so it needs neither.
- **A test case's assertions** can use an unchecked result freely. If it holds an error, the test case fails ([ADR 0037](0037-test-case-trigger-source.md)).

### Passing an error

An action passes an error along explicitly with a `pass` statement:

```ebnf
PassStatement = PassKeyword, Expression ;
```

```cant
action Welcome(email: TEXT): TEXT raises AccountLocked
    body
        result := FindUser(email)
        if result instanceOf UserNotFound
            return "No such user"
        if result instanceOf AccountLocked
            LogLocked(email)
            pass result
        return "Welcome, ${result.name}"
```

Deferring is enough when the action has nothing to do before its caller gets the error. `pass` is for when it does, since an identifier narrowed to an error has no value to use or return.

`pass` is treated as equivalent to `return` and `raise`, except that the action's result holds the error it is given:

- It ends the action immediately, and nothing after it in the action runs.
- It can only be used in an action's body, wherever `return` can.
- Wherever the compiler checks that an action returns, a path that ends in `pass` counts as returning.
- Like `return` and `raise`, `pass` is a keyword reserved everywhere.

`pass` can pass any error that the action's `raises` clause lists, or that `raises @all` covers. Passing any other error is a compile-time error.

`pass` can also take an unchecked result, if its value type is compatible with the action's return type, and every error it may hold is one the action can pass. If the result holds an error, `pass` passes it along. If it holds a value, `pass` returns that value. So `pass FindUser(email)` does what `return FindUser(email)` does, and says that an error may be passed along.

### Ignoring an error

A program says that it is going to ignore a potential error with the `ignore` keyword. `ignore` takes a value that may hold an error, such as a call or an identifier that holds a result:

```cant
ignore SendReceipt(invoice)

user := FindUser(email)
ignore user

owner := ignore FindUser(ownerEmail)   // the result is kept, and marked as ignored
```

`ignore` is a prefix operator, like `isEmpty` ([ADR 0016](0016-handling-optional-values.md)), and binds at the same level, between `orElse` and `**` ([ADR 0019](0019-operators.md)):

```ebnf
Prefix = (IsEmptyKeyword | IgnoreKeyword | "!" | "-"), Prefix | Fallback ;
```

So `ignore FindUser(email).name` is `ignore (FindUser(email).name)`: the `.name` uses the unchecked result, and `ignore` covers it, so the program panics if it holds an error. `ignore` binds more tightly than the binary operators, so `ignore Sqrt(x) + 1` ignores the error from `Sqrt`, but ignoring the error from a division needs parentheses, as in `ignore (total / count)`. `ignore user` on its own line is an expression statement ([ADR 0007](0007-actions.md)). Like `isEmpty`, `ignore` is a keyword.

`ignore` applies to every error the value may hold, and to every unchecked result used inside its operand. It cannot name particular errors to ignore.

`ignore` says that the program does not expect the error, and accepts a panic if it is wrong. The program can then use the result without checking it or listing its errors:

- `owner := ignore FindUser(ownerEmail)` marks the result that `owner` holds, so every use of `owner` is allowed, and panics if `owner` holds an error.
- `ignore user` marks `user` for the rest of the block it is in, and the blocks inside that.

`ignore` does not prevent the panic, and does not narrow: `owner` keeps its error return type, so the program can still check it with `instanceOf`. A result that is ignored and never used does not panic. Unlike `return`, `raise` and `pass`, `ignore` does not end the action.

Calling an action that can give an error, without assigning or otherwise using its result, also ignores each error that the calling action does not list in its `raises` clause, as if `ignore` were written. The errors it does list are deferred (see Deferring an error):

```cant
SendReceipt(invoice)   // the same as: ignore SendReceipt(invoice), if none of its errors are listed
```

### Unhandled errors

Every result that may hold an error must have some kind of handling. A result is handled when the program:

- checks it with `instanceOf` (see Handling an error),
- passes it along with `pass`,
- ignores it with `ignore`,
- calls the action without using its result, which defers the errors that are listed and ignores the rest, or
- uses it, when each error it may still hold is listed in the action's `raises` clause, which defers the error (see Deferring an error).

A result that has none of these, such as one given to an identifier that is never read, checked or ignored, is a compile-time error:

```cant
user := FindUser(email)   // error: the result is never handled
return "Done"
```

Every error a result may hold must be handled. A result that is checked for some of its errors, and then neither checked for the rest nor passed, ignored or deferred, is a compile-time error for the errors that were not checked. `instanceOf ERROR` checks for every error at once.

```cant
result := FindUser(email)
if result instanceOf UserNotFound
    return "No such user"
return "Done"   // error: AccountLocked is never handled
```

### Assertions

Cant has an `assert`, which checks that a `BOOLEAN` condition holds at runtime. If the condition is `false`, the program panics (see Panics). A failed assertion is not an error that a program can check, pass or ignore, so `assert` adds nothing to an action's `raises` clause.

```ebnf
AssertStatement = AssertKeyword, Expression, [",", Expression] ;
```

```cant
assert count > 0
assert count > 0, "count must be positive, but was ${count}"
```

`assert` is a statement, so, like `return`, `raise` and `pass`, it can only be used in an action's body, and it is a keyword reserved everywhere. The condition must be a `BOOLEAN` expression. A condition of any other type is a compile-time error. An optional message follows a comma. It is `TEXT`, and the interpreter can include it when it reports the panic.

A passing `assert` narrows types as appropriate, as an `if` whose other branch always returns would ([ADR 0016](0016-handling-optional-values.md), [ADR 0033](0033-unknown-type.md)). The code after it only runs when the condition is `true`, so it gets the narrowing a `true` condition gives:

```cant
assert !isEmpty user
Greet(user)                 // valid: user is narrowed to User

assert !(result instanceOf ERROR)
return result               // valid: result is narrowed to its value type
```

### Panics

Panics are handled by the interpreter, not by the program. A program cannot catch or recover from a panic. The interpreter decides what happens when one occurs, including what the panic stops and what the trigger that started the action reports to an HTTP caller, as it decides how a refused `auth` rule is reported ([ADR 0010](0010-security.md)).

Cant has no transactions. When an action raises an error, defers one, passes one along or panics, nothing it has already done is undone.

A facet that cannot be derived ([ADR 0017](0017-faceted-types.md)), such as the contents of an entity whose `@id` no longer exists, panics. It is not an error that a program can check, pass or ignore ([ADR 0029](0029-accessing-facets.md)).

### Errors that reach a trigger

An error that the action a trigger runs ends with goes back to the trigger's source, which may handle it or pass it on to the interpreter ([ADR 0025](0025-trigger-sources.md)).

### Built-in errors

The language has a fixed set of **built-in errors** for the runtime errors that earlier ADRs leave to this one. Every built-in error is an `ERROR`, like a declared error, and none of them has `data`:

| Error | Raised when |
| --- | --- |
| `DivisionByZero` | The right-hand side of `/` or `%` is zero ([ADR 0019](0019-operators.md)) |
| `FractionalModulo` | An operand of `%` is not a whole number ([ADR 0019](0019-operators.md)) |
| `InvalidEnumValue` | A value converted to an enum is not one of the enum's values ([ADR 0013](0013-enums.md)) |
| `IndexBeforeStart` | A value is assigned to a negative index before the start of an array ([ADR 0021](0021-collections.md)) |
| `DefaultUnavailable` | A model field's default value cannot be worked out when an object is created ([ADR 0027](0027-object-shapes.md)) |
| `RequiredField` | A required field, named by an expression, is deleted ([ADR 0027](0027-object-shapes.md)) |
| `UnknownField` | A value is assigned to a field that the model does not have, named by an expression ([ADR 0027](0027-object-shapes.md)) |
| `CardinalityViolation` | A change to a relationship, or a delete, would break a relation's cardinality ([ADR 0035](0035-entity-relationships.md)) |
| `NotFound` | No entity matches a `single`, or an entity being updated is no longer stored ([ADR 0051](0051-storing-and-finding-entities.md)) |
| `Duplicate` | An entity being created or updated would have the same `identity` as another ([ADR 0051](0051-storing-and-finding-entities.md)) |

Built-in errors are handled like any other error: they can be checked with `instanceOf`, deferred, passed or ignored. Each comes from a construct that already has a way to give an error:

- `DivisionByZero` and `FractionalModulo` are part of the result of `/` and `%` (see Errors from operators).
- `InvalidEnumValue` comes from converting a value to an enum ([ADR 0013](0013-enums.md)), and only when the compiler cannot tell that the value is one of the enum's values, so passing or returning an enum value or a constant expression never gives it.
  - When an argument is converted, it is part of the call's result, as if the action listed it in `raises`.
  - When a `return` converts its value, the error is raised from the action, as statements raise theirs (below), so the action must list `InvalidEnumValue` in its `raises` clause. Leaving it out is a compile-time error. Unlike an assignment or a `delete`, a `return` cannot have `ignore` before it, and `ignore` before the returned value does not cover its conversion, so there is no way around listing it.
- `CardinalityViolation` is raised from the action when a change to a relationship, or a delete, would break a cardinality, including a call to `add` or `remove` on a to-many navigation field ([ADR 0035](0035-entity-relationships.md)), as statements raise their errors (below): the action must list it in `raises`, unless the change is ignored.
- `DefaultUnavailable` is raised from the action when an object is created and a default cannot be worked out ([ADR 0027](0027-object-shapes.md)), as `IndexBeforeStart`, `RequiredField` and `UnknownField` are raised by statements (below): the action must list it in `raises`, unless the creation is ignored.
- `NotFound` and `Duplicate` are part of the result of `single`, `create` and `update`. So are any `CardinalityViolation` and `DefaultUnavailable` from `create`, `update` or the `delete` of an entity, instead of being raised from the action as above. When one of those three is on its own line, each of its errors must be listed in `raises`, or the line ignored ([ADR 0051](0051-storing-and-finding-entities.md)).

A program can also raise a built-in error itself, if it lists it in `raises`, as with a declared error.

The built-in errors live in a module, `cant::Errors`, which a program imports like any other module ([ADR 0006](0006-imports.md)), as it does `cant::Collections` ([ADR 0021](0021-collections.md)). It is declared in Cant, in `stdlib/Errors.cant` in `@dancrumb/cant-compiler`, as an `export error` with no `data` for each built-in error. A program must import `cant::Errors` before it can name a built-in error, such as in `raises`, `raise` or `instanceOf`. An operator or statement can still raise a built-in error in a program that has not imported it, and the program can still handle it with `instanceOf ERROR`, `raises @all`, or `ignore`. The examples here import it `into Errors`, so its errors are named as in `Errors::DivisionByZero`; without `into`, they would be placed in the current namespace. Their names are not reserved, so a program can declare its own error with the same name in its own namespace:

```cant
import cant::Errors into Errors

action Average(total: NUMBER, count: NUMBER): NUMBER raises Errors::DivisionByZero
    body
        return total / count      // ends with DivisionByZero if count is 0
```

`IndexBeforeStart`, `RequiredField` and `UnknownField` come from assignment and `delete` statements ([ADR 0007](0007-actions.md)), which give no result that a program could check. When such a statement fails, the error is raised from the action, as if the action had a `raise` statement at that point, unless the statement is ignored with `ignore`. As with `raise`, an action whose statement can raise such an error must list it in its `raises` clause, unless the statement is ignored. Otherwise it is a compile-time error:

```cant
import cant::Errors into Errors

action SetField(customer: Customer, field: TEXT, value: TEXT): VOID raises Errors::UnknownField
    body
        customer[field] := value          // raises UnknownField if Customer has no such field

action TrySetField(customer: Customer, field: TEXT, value: TEXT): VOID
    body
        ignore customer[field] := value   // the error is ignored
```

```ebnf
IgnoredStatement = IgnoreKeyword, (AssignmentStatement | DeleteStatement) ;
```

When an ignored assignment or `delete` fails, it changes nothing, and the action moves on to its next statement.

### Errors from operators

Operators ([ADR 0019](0019-operators.md)) have a defined set of errors that they can raise, such as for division by zero. An operator that can raise an error behaves like a call to an action whose `raises` clause lists those errors: its result can be checked, and using it unchecked defers its errors, so they must be listed or ignored (see Deferring an error). `/` can raise `DivisionByZero`, including when it divides a `DURATION` ([ADR 0026](0026-dates-and-times.md)), and `%` can raise `DivisionByZero` and `FractionalModulo`. So `total / count` can be used in an action that lists `DivisionByZero`, or as `ignore (total / count)`, or once it has been checked, but is otherwise a compile-time error, unless the compiler knows that `count` is a non-zero constant.

When the right-hand side of `/` or `%` is a constant expression, one the compiler can work out, and its value is not zero, as in `total / 2`, `n % -3` or `seconds / (60 * 60)`, dividing by zero cannot happen. The compiler treats that operation as raising no division-by-zero or modulo-by-zero error. A constant expression is made of literals, enum values ([ADR 0013](0013-enums.md)), operators applied to constant expressions, strings that only interpolate constant expressions ([ADR 0008](0008-strings.md)), object values whose members' values are all constant expressions ([ADR 0021](0021-collections.md), [ADR 0027](0027-object-shapes.md)), and identifiers whose values the compiler knows because they were given a constant expression, including top-level constants ([ADR 0034](0034-top-level-constants.md)). Identifiers are immutable ([ADR 0030](0030-mutability.md)), so such an identifier keeps its known value:

```cant
secondsPerHour := 60 * 60
hours := elapsed / secondsPerHour   // cannot raise an error
```

An object value is a constant expression when every member's value is one, as in `{ retries := 3, timeout := 60 * 60 }`, including members whose values are themselves such objects. Because an object's fields can be changed ([ADR 0027](0027-object-shapes.md)), two rules keep a constant object from becoming shared, changing state:

- **A fresh object each time.** Each time a constant object is used, it gives a new object, with the same members, as if the object value were written out at that point. So when a top-level constant holds an object, every use of the constant gets its own object, and changing one never changes another, or the constant ([ADR 0034](0034-top-level-constants.md)). Objects are equal only when they are the same object ([ADR 0019](0019-operators.md)), so two uses of the same constant object are not equal: `defaults == defaults` is `false`.
- **Identifiers in a body.** An identifier in an action's body that is given a constant object, as in `config := { retries := 3 }`, holds that one object, which can then be changed like any other. So it is not a constant expression itself, unlike an identifier given a `NUMBER` or a `TEXT`.

Array, map and set values are never constant expressions, even when every element is one, so a constant cannot hold a collection.

Dividing by a constant expression whose value is zero, with `/` or `%`, as in `n / 0` or `n % (2 - 2)`, is a compile-time error. `%` can still raise its error for a fractional operand when the compiler cannot tell that both operands are whole numbers.

## Consequences

- The errors an action can return are part of its signature, so a caller can see every error it may have to deal with, and the compiler checks that each one is handled.
- Every potential error must be handled, by checking, deferring, passing or ignoring it. A program that does not want to handle an error has to say so, with `ignore`, in its `raises` clause, or by not using a call's result. A call on its own line can still lose an error silently, but only one that the calling action does not list.
- An action can leave an error to its caller by naming it once in its signature, rather than checking for it at every use. An error only travels up through actions whose signatures list it. The cost is that an action can end at any use of an unchecked result, which only its signature and the called action's show, not the line itself.
- Adding an error to a `raises` clause changes what the calls on their own lines in that action do: they end the action with that error, where they ignored it before. With `raises @all`, every such call does.
- A result can't cause a panic by holding an error unless the program ignored it, so every place where that can happen is marked with `ignore`.
- Errors are checked with `instanceOf` and narrowing, the same tools a program uses for optionals and `UNKNOWN`, so there is no separate `try`/`catch` construct to learn.
- Arithmetic is stricter than in most languages. A division by anything other than a non-zero constant gives a result that must be checked, or whose errors must be listed or ignored, and assignments and `delete`s by expression must declare or ignore their errors.
- `raises @all` saves listing errors, but its callers still have to handle every error, so it does not weaken checking further up.
- Panics cannot be caught by a program. The interpreter decides what a panic stops and how it is reported, so a program cannot rely on what happens after one, and nothing is rolled back.
- `error`, `ERROR`, `raise`, `pass`, `ignore` and `assert` become keywords reserved everywhere, and `raises`, `data` and `with` become contextual keywords. The parser needs error declarations, `raises` clauses on signatures, and the new statements.
- The built-in errors live in `cant::Errors`, so a program has to import it to name one, but a program that never names a built-in error does not need it.
