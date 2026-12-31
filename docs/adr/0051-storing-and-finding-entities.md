# 0051. Storing and finding entities

- **Status:** Accepted
- **Date:** 2026-12-30

## Context

A program can declare entities ([ADR 0022](0022-entities.md)), relate them ([ADR 0035](0035-entity-relationships.md)) and say which data store holds them ([ADR 0050](0050-data-stores.md)). This ADR defines the keywords that store entities, and find those that are stored.

Earlier ADRs constrain the design:

- Assigning to an entity's field changes only the value the program holds. The change is stored when the program saves the entity with a keyword ([ADR 0022](0022-entities.md)).
- An entity's hidden fields aren't part of its type ([ADR 0022](0022-entities.md)), but some of them, such as a password hash, still need a value when the entity is created.
- `delete` also removes a collection's members ([ADR 0021](0021-collections.md)) and clears optional fields ([ADR 0027](0027-object-shapes.md)).
- A program can read an entity's `@id` ([ADR 0024](0024-built-in-values.md)), but a condition tests an entity's fields, so it can't find an entity by one.
- A data store reports a duplicate or a missing entity as a result, and throws for anything else, which panics ([ADR 0050](0050-data-stores.md)).
- Cant has no transactions ([ADR 0023](0023-error-handling.md)).

## Decision

Cant has five keywords for stored entities:

| Keyword | What it does | Its value |
| --- | --- | --- |
| `pageOf` | Finds some of the entities that match a condition | A `PAGE(E)` |
| `single` | Finds one entity | An `E`, or `NotFound` |
| `create` | Stores a new entity | The new `E` |
| `update` | Stores the changes made to an entity | None |
| `delete` | Removes a stored entity | None |

```cant
import cant::Errors into Errors

action Register(email: TEXT, name: TEXT, passwordHash: TEXT): User raises Errors::Duplicate
    body
        return create User(email, name, passwordHash)

action Rename(email: TEXT, name: TEXT): VOID raises Errors::NotFound, Errors::Duplicate
    body
        user := single User where email == email
        user.name := name
        update user

action ActiveUsers(offset: NUMBER): PAGE(User)
    body
        return pageOf User where active == true orderBy name offset offset size 20
```

The grammar below uses ISO/IEC 14977 EBNF, following the conventions of [ADR 0007](0007-actions.md).

```ebnf
Expression    = DataExpression | OrExpression ;
DataExpression = [IgnoreKeyword], (PageQuery | SingleQuery | Create | Update | DeleteEntity) ;

PageQuery     = PageOfKeyword, Name, [Where], [OrderBy],
                [OffsetKeyword, Additive], SizeKeyword, Additive ;
SingleQuery   = SingleKeyword, Name, [Where], [OrderBy] ;
Where         = WhereKeyword, Condition ;
Condition     = AndCondition, {"or", AndCondition} ;
AndCondition  = FieldTest, {"and", FieldTest} ;
FieldTest     = Identifier, ComparisonOperator, Additive
              | ["!"], IsEmptyKeyword, Identifier
              | ["!"], "(", Condition, ")" ;
OrderBy       = OrderByKeyword, OrderField, {",", OrderField} ;
OrderField    = Identifier, [AscKeyword | DescKeyword] ;

Create        = CreateKeyword, Name, ["(", [ArgumentList], ")"], [WithKeyword, Expression] ;
Update        = UpdateKeyword, Postfix, [WithKeyword, ObjectValue] ;
DeleteEntity  = DeleteKeyword, (Identifier | BuiltIn) ;

PageType      = PageKeyword, "(", Name, ")" ;
```

All five are expressions that can be used only in an action's body. Anything else that needs one, such as an `auth` rule or a test case's assertion, calls an action. The entity must have an affinity with a data store ([ADR 0050](0050-data-stores.md)).

Each binds more loosely than any operator, so using its value in a larger expression needs parentheses, as in `(single User where email == email).name`.

### Conditions

A `where` clause says which entities to find. Without one, every entity of the type matches.

**In each comparison, the left side names a field of the entity, and the right side is an ordinary expression of the action.** So in `email == email`, the first `email` is the field and the second is the action's parameter, just as in an argument written `email := email` ([ADR 0020](0020-action-parameters.md)). Neither can be mistaken for the other, whatever names the action uses.

| Condition | Matches when |
| --- | --- |
| `field == value`, `field != value` | The field is, or isn't, equal to the value |
| `field < value`, and `<=`, `>`, `>=` | The field is ordered before or after the value |
| `field in values` | The field's value is in the array or set |
| `isEmpty field` | The optional field has no value |

- **Combining.** Conditions are combined with `and`, `or` and parentheses, with their usual precedence ([ADR 0019](0019-operators.md)). `!` goes before `isEmpty` or a parenthesis, as in `!(status in closed)`.
- **Types.** Types must match, and only types that can be ordered can be compared with `<` ([ADR 0019](0019-operators.md)). A `BOOLEAN` field is compared like any other, as in `active == true`.
- **Optional fields** can be compared without checking them first. A comparison with a field that has no value is `false`, even with `!=` ([ADR 0050](0050-data-stores.md)).
- **Which fields.** A condition uses the names that the entity exposes. A hidden field isn't part of the entity's type, so it can't be used.
- **Related entities.** A navigation field that reaches one entity can be compared with `==`, `!=` or `in`, as in `owner == @subject`, if its entity holds the reference ([ADR 0050](0050-data-stores.md#relations)). Any other navigation field is a compile-time error.
- **Nothing else.** The left side can't be a value, a calculation or a field of a field, so `18 < age` and `owner.name == name` are errors. Every condition is therefore one that a store can answer itself.

The values are worked out once, before the store is asked.

### `pageOf`

`pageOf` gives a page: up to `size` of the entities that match, after skipping the first `offset`. `size` is required, so a program never loads every entity by accident. `offset` is `0` when it is left out.

`orderBy` lists the fields to sort by, each ascending unless it is followed by `desc`. Entities without a value for a field come last ([ADR 0050](0050-data-stores.md)). Entities that are equal by these fields, or all of them if there is no `orderBy`, are in an order that the store chooses but doesn't change between queries. So if nothing is stored in between, following one page with the next neither repeats nor misses an entity.

The value is a `PAGE(E)`, a type written like `SET(E)`, where `E` is an entity. It can be used wherever a `TypeRef` can ([ADR 0012](0012-base-types.md)). It has four fields:

| Field | Type | Holds |
| --- | --- | --- |
| `items` | `[E]` | The entities on this page, in order |
| `total` | `NUMBER` | How many entities match, on every page |
| `offset` | `NUMBER` | The `offset` that was asked for |
| `size` | `NUMBER` | The `size` that was asked for, even if the page has fewer entities |

```cant
page := pageOf Task where owner == user orderBy due desc size 20
for task in page.items
    Show(task)
hasMore := page.offset + page.size < page.total
```

- A page with no entities isn't an error. Its `items` is empty, and `total` still counts every match, such as when `offset` is past the end.
- `offset` must be a whole number that isn't negative, and `size` a whole number of at least `1`. A constant that isn't is a compile-time error, and any other value that isn't panics. A program that takes them from a request checks them first.
- A page's fields can't be assigned. Pages are only made by `pageOf`.

### `single`

`single` gives the one entity that matches. If there is none, its result holds `NotFound`, and is handled like the result of an action that raises it ([ADR 0023](0023-error-handling.md)): it can be checked, deferred, passed or ignored.

```cant
user := single User where email == email
if user instanceOf Errors::NotFound
    return "No such user"
return "Welcome, ${user.name}"
```

If more than one entity matches:

- **Without `orderBy`,** the program panics. `single` says that there is only one, so finding two means the program or its data is wrong, and choosing one would hide that.
- **With `orderBy`,** `single` gives the first, as in `single Invoice where customer == customer orderBy issued desc` for the latest invoice.

### `create`

`create` stores a new entity and gives it as its value, with its contents loaded. Its fields are given as an error's `data` is in a `raise` ([ADR 0023](0023-error-handling.md)):

```cant
user := create User(email := email, name := name)   // by field
user := create User(email, name)                    // the short form
user := create User with record                     // a UserRecord
task := create Task(owner := user) with record      // a TaskRecord, and a navigation field
```

- **Fields** are those of the entity's model, by their names in the model, including those the entity hides. This is how a hidden field gets its value. Navigation fields can be given too.
- **`with`** gives a value of the entity's model, matched as an argument is ([ADR 0020](0020-action-parameters.md)). Any arguments before it can then name only navigation fields.
- **What can be left out.** Optional fields can be left out, and get their defaults. A navigation field can be left out unless its far end is `1` or `1..*`. Leaving out anything else is a compile-time error.

### `update`

`update` stores the changes the program has made to an entity value, by assignment or `delete`, since the value was found, created or last updated. Only those fields are sent to the store, so changes made elsewhere to other fields are kept. If two programs change the same field, the later update wins.

`with` changes fields and stores them in one step. It uses the model's names, as `create` does, so it can change a hidden field:

```cant
user.name := name
delete user.nickname
update user

update user with { passwordHash := hash }
```

- **Nothing changed.** If there are no changes, `update` does nothing.
- **If it fails** with an error, the value keeps its changes, so the program can correct them and try again.
- **Relationships.** `update` also stores the changes made to the entity's relationships. A relationship can be changed from either end ([ADR 0035](0035-entity-relationships.md)), and updating the entity at either end stores it. After `Collections::add(set := user.tasks, value := task)`, either `update user` or `update task` will do.
- **Other values.** Finding the same entity twice gives two values. Updating one doesn't change what the other holds.

### `delete`

`delete` followed by an identifier, or by `@subject`, removes that entity from its store:

```cant
delete task           // removes the stored Task
delete task.notes     // clears a field, which `update` then stores
delete tasks[0]       // removes an element from an array
```

The other two are defined by earlier ADRs ([ADR 0021](0021-collections.md), [ADR 0027](0027-object-shapes.md)). `delete` on a member or an index never removes a stored entity, so `delete task.assignee` only clears the relationship. To remove the assignee itself, a program gives it to an identifier first. Applying `delete` to an identifier that isn't an entity is a compile-time error.

If the entity has already been removed, `delete` does nothing, as it does for a map member that isn't there. Deleting an entity doesn't delete those related to it: if one of them must have it, the delete fails ([ADR 0035](0035-entity-relationships.md)).

The program still holds the value afterwards. Fields that were loaded can be read, but loading them panics ([ADR 0029](0029-accessing-facets.md)), and updating it gives `NotFound`.

### Errors

Two built-in errors are added to `cant::Errors` ([ADR 0023](0023-error-handling.md)). Neither has `data`:

| Error | Raised when |
| --- | --- |
| `NotFound` | No entity matches a `single`, or an entity being updated is no longer stored |
| `Duplicate` | Another entity of the type has the same `identity` |

Each keyword's result can hold only these errors:

| Keyword | Errors |
| --- | --- |
| `pageOf` | None |
| `single` | `NotFound` |
| `create` | `Duplicate`, if the entity has an `identity`; `CardinalityViolation`, if a navigation field it is given could break a relation; `DefaultUnavailable`, if a default could fail |
| `update` | `NotFound`; `Duplicate`, if the entity has an `identity`; `CardinalityViolation`, if the entity has a relation that a change could break |
| `delete` | `CardinalityViolation`, if a related entity could be required to have this one |

The result of any of them can be given to an identifier and checked. `update` and `delete` have no value, so theirs is like that of an action that returns `VOID`:

```cant
result := update user
if result instanceOf Errors::Duplicate
    return "That email is already in use"
```

**On its own line, `create`, `update` or `delete` must have every error handled.** Each one must be listed in the action's `raises`, which defers it, or the whole line must be ignored, as in `ignore update user`. Otherwise it is a compile-time error. An action call on its own line is more lenient, and ignores the errors that aren't listed ([ADR 0023](0023-error-handling.md)), but here that would lose data without a word.

Anything else that goes wrong, such as a database that can't be reached, panics.

### More than one record

`create` and `update` can change several records when they change a to-many relationship, since the reference is held by the entities at the far end ([ADR 0050](0050-data-stores.md#relations)). Each record is stored completely or not at all, but the group isn't. If the store fails part way, the program panics and the records already stored stay changed.

### Layout

When a query ends an assignment, a `return` or a `pass`, its clauses can go on lines of their own, indented below it. They stay in the same order:

```cant
page := pageOf Task
    where owner == user and status in open
    orderBy due, title
    offset (number - 1) * 20
    size 20
```

### Keywords

`pageOf`, `single`, `create` and `update` are only special when a name follows them (or, for `update`, a built-in value), which no other expression allows. `where`, `orderBy`, `asc`, `desc`, `offset`, `size` and `with` are only special inside these expressions. All of them can still be used as names, as `offset offset` shows. `delete` is already reserved, and `PAGE`, like `SET`, is reserved everywhere.

## Deferred

- **Transactions**, and noticing that an entity has changed since it was loaded.
- **Entities that need each other.** If each end of a relation must have the other, as in `1 --- 1..*`, neither entity can be created first. That needs a way to create both at once.
- **Conditions on related entities**, such as `owner.name == name`, and on fields inside a structure.
- **Going through every entity.** A program can follow pages, but identifiers can't be reassigned ([ADR 0030](0030-mutability.md)), so it has to do so with an action that calls itself.
- **Counting, or testing whether an entity exists,** without loading any. For now, `pageOf … size 1` gives a `total`.
- **Changing many entities at once**, such as deleting all that match a condition.

## Consequences

- Programs can store, find, change and remove entities, and the compiler checks every field, type and error involved.
- Since the left of a comparison is always a field, parameters can share the fields' names, and every condition can be answered by the store. The cost is that `where` looks like an ordinary expression but allows less.
- Every page has a `total`, so a program can show how many pages there are. The cost is that the store counts every match for each page, which can be slow for a large table.
- Pages are found by offset, so an entity stored or deleted between two requests can make the next page repeat or miss one, and large offsets can be slow.
- A forgotten error from storing data is caught at compile time. The cost is that most actions that call `update` must list or handle at least `NotFound`.
- `create` and `update … with` can set hidden fields, so hiding a field keeps it from being read, not from being written.
- `delete task` and `delete task.assignee` look alike but do very different things. The rule is that only a bare identifier or `@subject` removes a stored entity.
- These keywords don't check who is asking. As with any other data, the `auth` rules of a program's triggers decide who can reach the actions that use them ([ADR 0010](0010-security.md)).
