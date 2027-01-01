# 0050. Data stores

- **Status:** Accepted
- **Date:** 2026-12-30

## Context

Entities are the records a Cant program stores ([ADR 0022](0022-entities.md)), but nothing says where. [ADR 0022](0022-entities.md) leaves that to the interpreter, so a program can't say that its users are in one database and its audit log in another, or use a database that already exists.

[ADR 0049](0049-secrets.md) met the same problem for secrets, and solved it with a `secretsStore`: a declaration that names a place, and points to the native code that reaches it. Data stores need more than that:

- They have to be configured, such as with a database's address, and part of that is often secret.
- They write as well as read, and have to find records by their contents.
- What they hold has a type that the program declares, and records that refer to each other ([ADR 0035](0035-entity-relationships.md)).

Earlier ADRs constrain the design:

- An entity is a faceted type, with two facets: its identifier, `@id`, and its contents. Either is enough to make an entity value, and the interpreter derives the other ([ADR 0017](0017-faceted-types.md)).
- An entity's `identity` fields also pick out exactly one entity of its type ([ADR 0010](0010-security.md), [ADR 0017](0017-faceted-types.md)). Finding a request's subject starts from them, not from an `@id` ([ADR 0032](0032-authentication.md)).
- An entity's contents are loaded when a field is first read, and a load that fails panics ([ADR 0029](0029-accessing-facets.md)).
- Native code is found when the program starts, and a program whose native code is missing doesn't start ([ADR 0036](0036-native-modules.md)).
- Cant has no transactions ([ADR 0023](0023-error-handling.md)).

This ADR decides how a program declares its data stores, how an entity is tied to one, and what a store's implementation must do. The keywords that create, update, delete and find entities are defined in [ADR 0051](0051-storing-and-finding-entities.md).

## Decision

The grammar below uses ISO/IEC 14977 EBNF, following the conventions of [ADR 0007](0007-actions.md).

```ebnf
DataStoreDeclaration = DataStoreKeyword, Identifier, FromKeyword, (ConstantStringLiteral | Name),
                       [?indent?, {SourceParameters | ?comment?}, ?dedent?] ;
EntityLine           = EntitySecurity | EntityModels | Visibility | Affinity ;
Affinity             = AffinityKeyword, Name ;
```

```cant
import cant::Secrets

secret DB_PASSWORD from Secrets::Environment

dataStore Main from "./postgres.js"
    parameters
        host := "db.internal"
        password := reveal DB_PASSWORD
        poolSize := 10

dataStore Audit from "./audit-log.js"

model UserRecord
    email: TEXT
    name: TEXT

entity User
    affinity Main
    identity email
    models
        UserRecord
    expose
        @all
```

### Declaring a data store

A `dataStore` declaration names a place that entities are stored. After `from` is its implementation, which is one of:

- **A file.** A string names an ECMAScript module, resolved as a `secretsStore`'s is ([ADR 0049](0049-secrets.md)). The module must export an implementation with the same name as the declaration, so `./postgres.js` exports `Main`.
- **An export of a Cant module.** A name refers to another `dataStore`, normally one that an imported module exports, such as `Postgres::Store`. The new store has the same implementation, but it is a store of its own, with its own parameters. Stores that refer to each other in a cycle are a compile-time error.

The second form differs from a `secretsStore`, where the two names mean the same store. A data store's parameters are part of what it is, so one library's implementation can be used for two databases:

```cant
import "./postgres.cant" into Postgres

dataStore Main from Postgres::Store
    parameters
        host := "db.internal"

dataStore Reports from Postgres::Store
    parameters
        host := "reports.internal"
```

To share one store between modules, a module exports it, and entities elsewhere name it directly, as in `affinity db::Main`.

A data store is a top-level declaration, and can be exported and imported ([ADR 0006](0006-imports.md)). Its name must differ from those of the other stores, constants and secrets in its namespace, as a `secretsStore`'s must.

### Parameters

A `parameters` block gives the values that the implementation is initialized with. It is written as a trigger source's is ([ADR 0025](0025-trigger-sources.md)), and is left out when there are none. Giving the same parameter twice is a compile-time error.

A parameter's value is a constant expression ([ADR 0023](0023-error-handling.md)), except that it can also `reveal` a declared secret, including inside a string or to read a field, as in `(reveal DB_LOGIN).password`. Passing a secret without `reveal` is a compile-time error, so searching for `reveal` still finds every place where a secret can escape ([ADR 0049](0049-secrets.md)).

A store that is declared `from` another store also gets that store's parameters, except those it gives itself. So a library can set defaults.

The compiler can't check a parameter's name or type, since the implementation isn't written in Cant. The implementation checks them when it is initialized (see [Starting and stopping](#starting-and-stopping)).

### Affinity

An `affinity` line in an entity's block names the data store that holds every entity of that type. An entity has at most one, and it must name a `dataStore`.

An entity doesn't need an affinity to be declared, but it can't be stored without one. Anything that would store, load or find such an entity is a compile-time error where the compiler sees it:

- creating or finding one ([ADR 0051](0051-storing-and-finding-entities.md));
- a relation with an entity that has an affinity, since the link between them is stored;
- a trigger whose source can have a subject ([ADR 0032](0032-authentication.md)), when a `subject` entity has no affinity, since the interpreter couldn't find the subject. The same goes for a membership entity.

So data never goes somewhere the program didn't name. Existing programs still compile, unless they have a relation or a trigger like these.

Two entities with the same name can't have an affinity with the same store, even from different namespaces, since the store knows them by name.

### The implementation

An implementation is a function that takes the store's parameters and a context, and returns the store, or a `Promise` of it:

```ts
export const Main = async ({ host, password, poolSize }, { signal, entities }) => {
  const pool = await connect({ host, password, poolSize, signal });
  return {
    async getOne(target, context) { /* … */ },
    async find(query, context) { /* … */ },
    async create(entity, contents, context) { /* … */ },
    async update(target, changes, context) { /* … */ },
    async delete(target, context) { /* … */ },
    async close() { await pool.end(); },
  };
};
Main.dialect = "postgres";
```

An implementation must also say which dialect of SQL its database uses, in a property of the function, `dialect`. It is a `string` that isn't empty, such as `"postgres"` or `"sqlite"`, or `"none"` if the store doesn't use SQL. Tools read it to generate what the store needs, such as its tables ([ADR 0058](0058-sql-schemas.md)). It is on the function, not on the store that the function returns, so that it can be read without the store's parameters or its database. An implementation that works with several databases is exported once for each.

The context's `entities` describes each entity that has an affinity with the store, so that the store can choose its tables or check that they exist:

```ts
interface EntityShape {
  name: string;
  /** The fields that identify an entity, if it has any. None of them is optional. */
  identity: string[];
  fields: { name: string; optional: boolean; type: FieldType }[];
}

/** An enum has the type of its values. `reference` is a link to another entity. */
type FieldType =
  | "text" | "number" | "boolean" | "dateTime" | "duration" | "file"
  | "reference"
  /** A collection, a model or an UNKNOWN. */
  | "structure";
```

A store has five methods, and an optional sixth, `close`. Each of the five can return its result or a `Promise` of it, and is given a context with an `AbortSignal`, `signal`, as a native action is ([ADR 0036](0036-native-modules.md#timeouts)):

```ts
interface DataStore {
  getOne(target: EntityFacets, context: NativeContext): StoredEntity | undefined;
  find(query: Query, context: NativeContext): { entities: FoundEntity[]; total?: number };
  create(entity: string, contents: Contents, context: NativeContext): { id: string } | "duplicate";
  update(target: EntityFacets, changes: Changes, context: NativeContext): "updated" | "missing" | "duplicate";
  delete(target: EntityFacets, context: NativeContext): "deleted" | "missing";
  close?(): void;
}
```

### Entities as facets

`getOne`, `update` and `delete` are given an entity as a faceted value: whichever of its facets the interpreter has.

```ts
/** At least one of `id` and `contents` is present. */
interface EntityFacets {
  /** The entity's type, by name, such as "User". */
  entity: string;
  /** The identifier facet, `@id`. */
  id?: string;
  /** The contents facet. */
  contents?: Contents;
}
```

A store must accept either facet:

- **If there is an `id`,** it picks out the entity, and `contents` is only what the program last saw. The store must not use `contents` to find the entity, since its identity fields may have changed.
- **If there is no `id`,** the entity is the one whose `identity` fields have the values in `contents`, which always has all of them. It may have no other fields. This is how the interpreter finds a subject from its claims ([ADR 0032](0032-authentication.md)).

The interpreter never passes `contents` alone for an entity that has no `identity`, since nothing in them would pick out one entity.

### Contents

Contents are a plain object, with a property for each field of the entity's model, by its name in the model. So they include hidden fields, and don't use the names that `expose` gives ([ADR 0022](0022-entities.md)). Values are represented as they are for native actions ([ADR 0036](0036-native-modules.md#representing-values)), and an optional field with no value has no property. Faceted values are the exception: each is held as its identifier, a `string`, which is an entity's `@id` or a `FILE`'s URL. The file itself is still kept by the interpreter ([ADR 0015](0015-files.md)).

The interpreter works out defaults before it calls `create`, so a store never has to.

### The operations

- **`getOne`** gives the entity's `id` and all its contents, as `{ id, contents }`, or `undefined` if there is no such entity.
- **`find`** gives the entities that match a query, in `entities`, each as `{ id, contents }`. It also gives a `total` if the query asks for one: how many entities match, whatever the query's `offset` and `size`. It can leave `contents` out, and the interpreter then loads them with `getOne` when they are needed ([ADR 0029](0029-accessing-facets.md)).
- **`create`** stores a new entity and gives its `id`, or `"duplicate"` if another entity of its type has the same `identity`.
- **`update`** changes a stored entity. `changes` is `{ set, clear }`: the fields to give a value, and the names of the optional fields to empty. Fields in neither keep their stored values, so two updates to different fields don't undo each other. It gives `"duplicate"`, and changes nothing, if the entity would have another's `identity`.
- **`delete`** removes a stored entity.

`update` and `delete` give `"missing"` if there is no such entity.

Each `create`, `update` and `delete` must happen completely or not at all, and must check `identity` as part of the same step, such as with a unique index. The interpreter can't do that check itself, because another program may be writing to the same store.

These results are the outcomes that a program might handle. How it sees them is defined in [ADR 0051](0051-storing-and-finding-entities.md). Anything else that goes wrong, such as a database that can't be reached, is thrown, and panics, as a load that fails does ([ADR 0029](0029-accessing-facets.md)).

### Identifiers

The store gives each entity its `@id`, as the result of `create`. The interpreter doesn't make one. A database that generates its own keys can use them, and so can one that already holds data.

An `id` is a `string` that isn't empty. A store whose keys are something else, such as numbers, converts them. An entity's `id` never changes, no other entity of its type has it, and it isn't used again after the entity is deleted. A program still can't read or choose one ([ADR 0024](0024-built-in-values.md)).

### Finding entities

`find` is given a query:

```ts
interface Query {
  entity: string;
  /** Every entity of the type matches when this is left out. */
  where?: Condition;
  orderBy?: { field: string; direction: "asc" | "desc" }[];
  /** How many matching entities to skip. */
  offset?: number;
  /** The most entities to give. Every one is given when this is left out. */
  size?: number;
  /** Whether to count every match. */
  total?: boolean;
}

type Condition =
  | { op: "and" | "or"; of: Condition[] }
  | { op: "not"; of: Condition }
  | { op: "=" | "!=" | "<" | "<=" | ">" | ">="; field: string; value: FieldValue }
  | { op: "in"; field: string; values: FieldValue[] }
  | { op: "empty"; field: string };
```

```ts
find({
  entity: "User",
  where: { op: "and", of: [
    { op: "=", field: "active", value: true },
    { op: ">", field: "age", value: 18 },
  ] },
  orderBy: [{ field: "name", direction: "asc" }],
  offset: 40,
  size: 20,
  total: true,
}, { signal })
```

A condition is data, not text in a query language, so a store can turn it into SQL, or anything else, and must pass its values as values, never as part of the text of a query.

A query must give the same answer from every store, so conditions mean what they do in Cant ([ADR 0019](0019-operators.md)):

- Fields are compared with values of their own type. Only `TEXT`, `NUMBER`, `DATE_TIME`, `DURATION`, and enums of `TEXT` or `NUMBER`, can be ordered, in a condition or in `orderBy`. `TEXT` is compared exactly, and ordered by UTF-16 code unit.
- A reference is compared by `id`, with `=`, `!=` and `in`. A structure can only be tested with `empty`.
- A comparison with a field that has no value is false, even with `!=`, and `not` makes it true. This isn't SQL's rule, where both are unknown, so a store that uses SQL has to allow for it.
- `orderBy` sorts by its first field, then its second, and so on. Entities with no value for a field come last, whichever the direction. Entities that are still equal, or all of them if there is no `orderBy`, can be in any order, but it must be the same for every query, such as by `id`, so that pages don't overlap.

A store that can't answer a query exactly must throw. It must not give an approximate answer, or ignore a condition.

### Relations

The interpreter stores a relation ([ADR 0035](0035-entity-relationships.md)) as a reference on one of its ends, the one whose navigation field reaches a single entity:

- **One to many.** `Task[owner]` has one `User`, so a `Task`'s contents have an `owner`, which is the `User`'s `id`. `user.tasks` isn't stored. It is found, with a `find` for the `Task`s whose `owner` is that user.
- **One to one.** Both ends reach a single entity, so the end that is written first in the relation holds the reference.
- **Many to many.** Neither end reaches a single entity, so there is nowhere to hold it. For now, a relation like this between entities with an affinity is a compile-time error. A program declares an entity for the link instead, as `Membership` is ([ADR 0032](0032-authentication.md)).

A reference is only an `id`, so related entities can be in different stores. The interpreter enforces cardinality, as [ADR 0035](0035-entity-relationships.md) says, and a store doesn't have to.

### Starting and stopping

The interpreter initializes data stores when the program starts, after it has read the program's secrets ([ADR 0049](0049-secrets.md)) and before any trigger runs. It initializes each store once, and only those that some entity has an affinity with. So a library can export a store that needs parameters without every program that imports it having to give them.

If anything goes wrong, the program doesn't start. As for secrets, every problem is reported at once, each naming the store: its module can't be loaded, it doesn't export the implementation, the implementation has no `dialect`, the implementation throws, or what it returns lacks one of the five methods. An implementation must not put a parameter's value in an error, since it may be secret, and the error's message is reported.

When the program ends, the interpreter calls `close` on each store that has it, and waits for it. Without that, an open connection could keep the process running.

`cant check` and `cant build` initialize nothing. A compiled program ([ADR 0039](0039-compiled-programs.md)) holds each store's implementation and parameters. A revealed secret is held as a reference to the secret, never as its value.

### Checking what a store returns

The interpreter checks what a store returns against the entity's declaration, as it does for a native action, and panics if it doesn't fit ([ADR 0036](0036-native-modules.md#checking-at-the-boundary)). So stored data that no longer matches its model is found when it is loaded, not when it is used.

### Tests

A test run never uses a program's data stores. Each test case has its own empty storage ([ADR 0037](0037-test-case-trigger-source.md)), which the interpreter provides in memory in place of every store, and the stores aren't initialized. So tests need no database, and can't change a real one.

### Keywords

`dataStore` is only special where a top-level declaration can start, `affinity` in an entity's block, and `parameters` and `from` in a `dataStore` declaration. All four can still be used as names.

## Deferred

- **Transactions**, and noticing that an entity has changed since it was loaded.
- **Many-to-many relations** that don't need an entity of their own.
- **More for `find`:** conditions on related entities or on fields inside a structure, and loading many entities by `id` at once.
- **Migrations.** What happens to stored data when an entity's model changes is up to the store, or to tools outside the language.
- **Checking parameters** at compile time, such as from a declaration of what an implementation takes.
- **A store in the standard library**, such as one for SQLite.

## Consequences

- Where each entity is stored can be read from its declaration, and moving one to another database changes one line, though not the data that is already stored.
- A program can use several stores at once, and existing databases with their own keys.
- Nothing is stored by accident in a place the program didn't choose. The cost is that even a small program has to declare a store before it can keep anything.
- A store accepts an entity by either facet, so the interpreter never has to look up an `@id` just to load, change or delete an entity that it knows by its `identity`.
- Filtering, ordering and paging happen in the store, so a program doesn't load records only to throw them away. The cost is that every store has to implement all of the conditions, with Cant's rules for text and missing values, which some databases make awkward.
- Because a relation is an `id`, entities in different stores can be related. Without transactions, two changes at the same moment can still break a cardinality, such as a `Task` being created while its owner is deleted. A database's own foreign keys can prevent that, but only within one store.
- Reading a to-many navigation field is a `find`, so doing it for each of many entities makes many queries.
- A mistake in a store's parameters is found when the program starts, not when it is compiled.
- A store is an ordinary function, with a `dialect`, that returns an object, so one can be written without a Cant package, unless it stores `DURATION`s, which need `CantDuration` ([ADR 0036](0036-native-modules.md#the-native-api)). That package isn't published yet, and would need to be.
