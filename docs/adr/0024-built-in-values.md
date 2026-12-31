# 0024. Built-in values

- **Status:** Accepted
- **Date:** 2026-11-15

## Context

A **built-in value** is written `@<identifier>` ([ADR 0009](0009-triggers.md)). Several ADRs use them, and promise a later ADR that gives the full list:

- `@subject`, `@anonymous` and `@defined` in `auth` rules and predicates ([ADR 0009](0009-triggers.md), [ADR 0010](0010-security.md)).
- `@id`, an entity's identifier facet ([ADR 0017](0017-faceted-types.md)).
- `@all`, which exposes or hides all of a model's fields in an entity ([ADR 0022](0022-entities.md)), and, in `raises @all`, lets an action give its caller any error ([ADR 0023](0023-error-handling.md)).

## Decision

Cant's built-in values are the ones listed here: `@subject`, `@anonymous`, `@defined`, `@id`, `@entity`, `@all`, `@result`, `@error`, `@now`, `@request`, `@message`, `@stdin`, `@stdout` and `@stderr`. The list is closed: a program or module cannot define built-in values of its own. Later ADRs can add more, such as for the current time or a new trigger source, and a future ADR may let programs define custom built-ins, but that is not planned for now. Some of the rules below come from earlier ADRs:

- The grammar is `BuiltIn = "@", Identifier`, with no space after the `@` ([ADR 0009](0009-triggers.md)). The `@` prefix is reserved, so built-in values cannot clash with anything a program declares ([ADR 0010](0010-security.md)).
- A built-in value is a special identifier. A program can't assign it, and it never changes while a trigger runs, so it follows the rules for identifiers: it can hold an unchecked result ([ADR 0023](0023-error-handling.md)), and checking it with `isEmpty` or `instanceOf`, or with a predicate such as `@subject is User`, narrows it as it would an identifier ([ADR 0016](0016-handling-optional-values.md), [ADR 0033](0033-unknown-type.md), [ADR 0010](0010-security.md)).
- `@now` is the `DATE_TIME` at which the current trigger fired, and has the same value throughout the trigger's run, in its settings, in its action and in every action that action calls ([ADR 0026](0026-dates-and-times.md)). A `TestCase` can set it with its `now` parameter ([ADR 0037](0037-test-case-trigger-source.md)). It is not a constant expression.
- `@stdin`, `@stdout` and `@stderr` are the interpreter process's standard input, output and error ([ADR 0040](0040-standard-streams.md)). `@stdin` has an unnamed input stream type, and `@stdout` and `@stderr` an unnamed output stream type, which a program can't write. They are not constant expressions.
- `@subject` is always defined: it is the subject that caused the trigger, or `@anonymous` when there is none ([ADR 0010](0010-security.md)).
- `@subject` has an unnamed built-in type with the fields `entityName: TEXT` and `identityFields: [TEXT]`, and `@subject is <type>` narrows it to that subject entity ([ADR 0010](0010-security.md)).
- `@anonymous` stands for no subject, and `@defined` is its opposite, for any subject that is not anonymous. So `@subject is @defined` is `true` exactly when `@subject is @anonymous` is `false` ([ADR 0010](0010-security.md)).
- `@anonymous` and `@defined` are the only built-in values that can be a `SubjectType` ([ADR 0009](0009-triggers.md)).
- `@id` is provided for every entity by the data store that holds it ([ADR 0017](0017-faceted-types.md), [ADR 0050](0050-data-stores.md)). It is a `TEXT`, and is read as a member of an entity, as in `user.@id`:
  - It can be read from any value whose type is an entity, including `@subject` once it is narrowed to one. Reading it from anything else is a compile-time error, and so is `@id` on its own.
  - Reading it never loads the entity's contents, and never fails ([ADR 0029](0029-accessing-facets.md)).
  - It can't be assigned, since the store chooses it.
  - It is an ordinary `TEXT` once read, so it no longer says which entity type it came from. A program can't make an entity from it.
  - The interpreter also uses it, to compare entities and to load their contents ([ADR 0017](0017-faceted-types.md)).

  An earlier version of this record made `@id` unreadable, without giving a reason. It is readable because a client outside the program needs an entity's `@id` to ask for it again, as in `GET /todos/{id}` ([ADR 0053](0053-http-requests.md)). It was never secret either, since converting an entity to text already gave it ([ADR 0011](0011-converting-values-to-text.md)). A program still can't turn an `@id` into an entity, so entities are still linked through navigation fields ([ADR 0035](0035-entity-relationships.md)).
- `@entity` is provided by the interpreter for every entity, and holds the entity's specific type ([ADR 0022](0022-entities.md)). Unlike `@id`, it cannot be read in Cant code, so `user.@entity` is an error. The interpreter uses it to resolve an entity's type at runtime, such as for `instanceOf` ([ADR 0033](0033-unknown-type.md)) and equality ([ADR 0017](0017-faceted-types.md)).
- `@result` is defined in every trigger, whatever its source, and holds what the action the trigger runs returned ([ADR 0009](0009-triggers.md)).
  - Its type is always an error return type ([ADR 0023](0023-error-handling.md)). If the action has an error return type, `@result` has that type, and holds either the action's value or the error it ended with. Otherwise, `@result` has an error return type whose value type is the action's return type and which has no errors, so it always holds the value the action returned.
  - When the action's return type is `VOID`, `@result` never holds a value, as with any result whose value type is `VOID` ([ADR 0012](0012-base-types.md), [ADR 0023](0023-error-handling.md)). For an action declared `: VOID raises SaveFailed`, `@result` holds either a `SaveFailed` or nothing at all, and once `SaveFailed` has been ruled out, using `@result` as a value is a compile-time error. It never holds `NOTHING`, which only an optional can hold ([ADR 0014](0014-optionals.md)).
- `@error` is provided by the `TestCase` source, and holds the error the test case's action ended with, if it gave one ([ADR 0037](0037-test-case-trigger-source.md)). Its type is an optional of the action's errors, and it is empty when the action returned a value.
- `@request` is provided by the HTTP request source, so it can only be used in a trigger on that source ([ADR 0025](0025-trigger-sources.md)). It has four parts:

  | Field | Holds | Type of each member |
  | --- | --- | --- |
  | `@request.body.<fieldName>` | The fields of the request's JSON body | The type of the action's parameter that the field is given to ([ADR 0053](0053-http-requests.md)) |
  | `@request.path.<paramName>` | The path parameters, named by `{paramName}` in the path | `TEXT`, or an entity when given to a parameter of that type ([ADR 0053](0053-http-requests.md)) |
  | `@request.query.<paramName>` | The values in the query string | `TEXT?` |
  | `@request.files.<fieldName>` | The uploaded files ([ADR 0015](0015-files.md)) | `FILE?` |

  A path parameter is always present, since a request only matches the trigger when its path does. The trigger's `endpoint` writes the path out ([ADR 0053](0053-http-requests.md)), so the compiler knows its parameters, and reading one it does not name, such as `@request.path.name` for the path `/invoices/{id}`, is a compile-time error.

  Reading a query value or file that the request does not have gives an empty optional, as reading a map member does ([ADR 0021](0021-collections.md)). So such a value can only be passed to an optional parameter, or checked first ([ADR 0020](0020-action-parameters.md)).

  ```cant
  trigger ShowInvoice on HttpRequest
      endpoint GET /invoices/{id}
      arguments
          invoice := @request.path.id
          page := @request.query.page
  ```

### Where they can be used

| Built-in value | Where it can be used |
| --- | --- |
| `@subject` | Anywhere: in any trigger and any action ([ADR 0010](0010-security.md), [ADR 0025](0025-trigger-sources.md)) |
| `@now` | Anywhere: in any trigger and any action, but not in a constant expression ([ADR 0026](0026-dates-and-times.md)) |
| `@stdin`, `@stdout`, `@stderr` | Anywhere: in any trigger and any action, but not in a constant expression ([ADR 0040](0040-standard-streams.md)) |
| `@anonymous`, `@defined` | Only in an `is` predicate about `@subject`, as its `SubjectType` ([ADR 0009](0009-triggers.md)) |
| `@all` | Only in an entity's `expose` and `hide` blocks ([ADR 0022](0022-entities.md)), and in `raises @all` ([ADR 0023](0023-error-handling.md)) |
| `@result` | Only in a trigger: in the `assertions` of a `TestCase` ([ADR 0037](0037-test-case-trigger-source.md)), and in the `body` and `responseHeaders` of an `HttpRequest` ([ADR 0053](0053-http-requests.md)) |
| `@error` | Only in the `assertions` of a trigger on `TestCase` ([ADR 0037](0037-test-case-trigger-source.md)) |
| `@request`, `@message` | Only in a trigger on a source that provides them ([ADR 0025](0025-trigger-sources.md)) |
| `@id` | Anywhere, but only as a member of an entity, as in `user.@id` |
| `@entity` | Nowhere: it cannot be read in Cant code. It can be written as a member name in a test case's `subject`, to name the subject's entity ([ADR 0037](0037-test-case-trigger-source.md)) |

Using a built-in value anywhere else is a compile-time error.

## Deferred

- **Custom built-ins.** A future ADR may let programs or modules define built-in values of their own.

## Consequences

- Every built-in value is listed in one place, with its type and where it can be used, so the compiler can reject any other `@` name, and any built-in used in the wrong place.
- The list is closed, so a program cannot add built-ins of its own, and new ones, such as the current time, need an ADR.
- `@subject` can be used anywhere, but source built-ins only in triggers, so actions get request and message data only through their parameters.
- A program can read an entity's `@id`, such as to put it in a link or a reply, but cannot build an entity from one. It is the same text that the entity converts to ([ADR 0011](0011-converting-values-to-text.md)). The cost is that an `@id` is only a `TEXT`, so the compiler can't stop a program from comparing a `User`'s with an `Organization`'s, or from keeping one in a field where a relation would be better.
- `@result` always has an error return type, so whatever reads it handles a successful result and an error in the same way, even for actions that cannot raise errors.
- The types in `@request.body` come from the action's parameters, so a trigger never declares a model for it ([ADR 0053](0053-http-requests.md)).
