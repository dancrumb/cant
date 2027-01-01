# 0058. Generating SQL schemas

- **Status:** Proposed
- **Date:** 2027-01-01

## Context

A program declares what it stores: its entities ([ADR 0022](0022-entities.md)), their relations ([ADR 0035](0035-entity-relationships.md)) and the data store that holds each one ([ADR 0050](0050-data-stores.md)). Someone who keeps them in an SQL database still has to write the tables by hand, or write a store that makes its own when it starts, as [`examples/todo/sqlite.mjs`](../../examples/todo/sqlite.mjs) does. Either way they repeat what the program already says, and have to get several details right that Cant has rules about, such as how text is ordered.

Many databases also aren't the program's to change. Their tables are made by a deployment step, with a reviewed file, and the program's own login can't create any.

Earlier ADRs constrain the design:

- A store is native code, and decides its own layout ([ADR 0050](0050-data-stores.md)). The compiler doesn't know which database it uses, or whether it uses one at all.
- All that a store is told about an entity is its `EntityShape`: its name, its `identity`, and each field's name, type and whether it is optional. The shape doesn't say which entity a reference is to, which values an enum has, or what is inside a structure.
- Queries must give the same answer from every store. `TEXT` is compared exactly and ordered by UTF-16 code unit, and an enum is ordered by its values ([ADR 0050](0050-data-stores.md#finding-entities)).
- Every field of an `identity` always has a value ([ADR 0010](0010-security.md#identity)).
- A store gives each entity its `@id`, a `TEXT` that is never used again ([ADR 0050](0050-data-stores.md#identifiers)).
- A reference can be to an entity in another store ([ADR 0050](0050-data-stores.md#relations)).

This ADR covers the schema only: the statements that create empty tables. Queries, a built-in SQL store and migrations are [deferred](#deferred).

## Decision

### The command

`cant generate sql` prints the SQL that creates the tables for one data store's entities:

```sh
cant generate sql main.cant                    # prints it
cant generate sql main.cant -o schema.sql      # writes it to a file
cant generate sql main.cant --store Cache      # for one of several stores
```

> **To align with ADR 0057.** The draft of ADR 0057, on OpenAPI documents, makes `cant generate` a group with a subcommand for each generator, which share rules for their input, output, `-o` and exit codes. This record follows that draft, and should be checked against it again once it is accepted. Only `--store` and `--root`, and loading the store's module, are particular to SQL.

- **Input.** An entry module or a compiled program, as for `cant run` ([ADR 0039](0039-compiled-programs.md#on-the-command-line)). A compiled program already holds everything the schema needs, so its format doesn't change.
- **The store's module** is loaded, to read its [dialect](#the-dialect), from the program's root, or the directory that `--root` names, as for `cant run`. The store isn't initialized, so no secret is read and no database is reached. A module that can't be loaded is a problem, such as when its dependencies aren't installed.
- **Output.** Standard output, or the file that `-o` names. The same program always gives the same text, with no date, version or path in it, so the file can be committed, and a build can compare it with a new one.
- **Problems.** They are all reported together, on standard error, and nothing is written. Unlike `cant build`, the command leaves an earlier file in place, since it is likely to be a reviewed one.
- **Exit codes.** 0 if it worked, 1 if the program or the schema has a problem, and 2 if the file can't be read.

#### Choosing a store

Each run is for one store, since different stores are usually different databases.

- If the program's entities have an affinity with only one store that uses SQL, it is used. Stores whose dialect is `"none"` don't count.
- If there are several, `--store` is required, and the error lists them. It takes the name the store is declared with or, if two modules declare stores with the same name, its symbol ID, such as `lib/audit.cant#Main`.
- If there are none, or `--store` names one that doesn't use SQL, that is an error.

Entities in other stores are left out, and so are entities without an affinity.

#### The dialect

The store's implementation says which dialect it uses, in its `dialect` property, which every implementation must have ([ADR 0050](0050-data-stores.md#the-implementation)):

```js
export const Main = ({ file }, { entities }) => { /* … */ };
Main.dialect = "sqlite";
```

So nobody has to give it to the command, and the schema can't be for a different database from the one the store uses. A store that is declared `from` another has the same implementation, and so the same dialect.

The command supports `"sqlite"` and `"postgres"`. An implementation can name any other dialect, such as `"mysql"`, and its programs still run, but generating a schema for it is an error that says which dialects are supported.

These two come first because they cover the two common cases, an embedded database and a server, and because both can follow Cant's rules. SQLite has to be 3.37 or later, for `STRICT` tables, and Node.js 22 comes with a later one than that. Nothing in the schema needs a recent PostgreSQL.

### An example

```cant
model UserRecord
    email: TEXT
    nickname?: TEXT
    joined: DATE_TIME

entity User
    affinity Main
    identity email
    models
        UserRecord
    expose
        @all

enum Priority
    Low := 1
    Medium := 2
    High := 3

model TaskRecord
    title: TEXT
    priority?: Priority := Priority.Medium
    done?: BOOLEAN := false
    estimate?: DURATION
    tags: SET(TEXT)

entity Task
    affinity Main
    models
        TaskRecord
    expose
        @all

relation User[tasks] 1 --- 0..* Task[owner]
```

For `postgres`:

```sql
CREATE TABLE "User" (
  "@id" bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  "email" text COLLATE "C" NOT NULL,
  "nickname" text COLLATE "C",
  "joined" timestamptz(3) NOT NULL
);

CREATE TABLE "Task" (
  "@id" bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  "title" text COLLATE "C" NOT NULL,
  "priority" double precision NOT NULL,
  "done" boolean NOT NULL,
  "estimate" bigint,
  "tags" jsonb NOT NULL,
  "owner" bigint NOT NULL
);

CREATE UNIQUE INDEX "User.@identity" ON "User" ("email");
CREATE INDEX "Task.owner" ON "Task" ("owner");

ALTER TABLE "Task" ADD CONSTRAINT "Task.owner" FOREIGN KEY ("owner") REFERENCES "User" ("@id");
```

For `sqlite`:

```sql
-- This only affects a new database. Cant's order for text needs it.
PRAGMA encoding = 'UTF-16be';

CREATE TABLE "User" (
  "@id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "email" TEXT NOT NULL,
  "nickname" TEXT,
  "joined" INTEGER NOT NULL
) STRICT;

CREATE TABLE "Task" (
  "@id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "title" TEXT NOT NULL,
  "priority" REAL NOT NULL,
  "done" INTEGER NOT NULL CHECK ("done" IN (0, 1)),
  "estimate" INTEGER,
  "tags" TEXT NOT NULL,
  "owner" INTEGER NOT NULL REFERENCES "User" ("@id")
) STRICT;

CREATE UNIQUE INDEX "User.@identity" ON "User" ("email");
CREATE INDEX "Task.owner" ON "Task" ("owner");
```

The statements have no `IF NOT EXISTS`. Running them against a database that already has the tables fails, rather than seeming to work and leaving old tables as they were.

### Names and quoting

A table has the entity's name, and a column has the field's name in the model, exactly as they are written. Names are always quoted. So a store finds a column by the name it is given, hidden and renamed fields included, and no naming convention has to be agreed on.

The identifier's column is `"@id"`. An index is named after its entity and field, as in `"Task.owner"`, or `"User.@identity"`. No Cant identifier can contain `@` or `.`, so these never clash with a field or an entity.

SQL's keywords are safe once they are quoted, and Cant's identifiers are only ASCII letters, digits and `_`. But some names still don't work in a dialect, and each is a problem that the command reports:

| Dialect | Names that are refused |
| --- | --- |
| `sqlite` | Two entities, or two fields of an entity, whose names differ only in case, which SQLite treats as the same even when they are quoted. Entities whose names start with `sqlite_`, in any case |
| `postgres` | Any name longer than 63 bytes, including an index's, since PostgreSQL shortens it without an error, and two could become the same. Fields with a system column's name: `ctid`, `xmin`, `xmax`, `cmin`, `cmax` and `tableoid` |

Tables aren't given a schema, so PostgreSQL's `search_path` decides where they go.

### Columns

| Cant type | `sqlite` | `postgres` | Holds |
| --- | --- | --- | --- |
| `TEXT` | `TEXT` | `text COLLATE "C"` | The text |
| `NUMBER` | `REAL` | `double precision` | The same 64-bit number |
| `BOOLEAN` | `INTEGER`, with a `CHECK` that it is 0 or 1 | `boolean` | |
| `DATE_TIME` | `INTEGER` | `timestamptz(3)` | The instant. In SQLite, milliseconds since 1970-01-01T00:00:00Z |
| `DURATION` | `INTEGER` | `bigint` | Milliseconds |
| `FILE` | `TEXT` | `text COLLATE "C"` | Its URL ([ADR 0050](0050-data-stores.md#contents)) |
| An enum | As its value type | As its value type | The member's value |
| A collection, a model or `UNKNOWN` | `TEXT` | `jsonb` | JSON ([below](#structures)) |
| A reference, in the same store | `INTEGER` | `bigint` | The other entity's `@id` |
| A reference, to another store | `TEXT` | `text COLLATE "C"` | The other entity's `@id` |

- **Optional fields** allow `NULL`, and every other column is `NOT NULL`. A field with a default always has a value, so it is `NOT NULL` too. The default isn't in the schema, since the interpreter works it out before it calls `create`.
- **`NUMBER`** isn't an integer or a decimal type, since either would change some of the values that Cant can hold.
- **`DATE_TIME`** isn't ISO 8601 text in SQLite, since years before 0000 or after 9999 would sort wrongly. To read one by hand, use `datetime("joined" / 1000, 'unixepoch')`. PostgreSQL can't hold instants before 4713 BC, so storing one fails.
- **`DURATION`** isn't an `interval` in PostgreSQL. An `interval` keeps months, days and time apart, and a `DURATION` is only an exact length.
- **Enums** aren't a PostgreSQL `ENUM` type, which sorts by the order its members are declared in, where Cant sorts by their values.
- **`STRICT`** makes SQLite refuse a value of the wrong type, which it would otherwise store.

#### What the schema checks

The schema enforces what the interpreter can't make certain of by itself, because another program may be writing at the same time: that an `identity` is unique, and that a reference leads somewhere. It also declares each column's type and whether it can be empty.

It doesn't repeat checks that the interpreter makes on every value it stores and loads. In particular, **an enum's column has no `CHECK` for its values**. Adding a member to an enum is a common change, and with a `CHECK` it would need the table to change too. SQLite can't change a `CHECK` without rebuilding the table. A bad value that something else writes is still found when it is loaded ([ADR 0050](0050-data-stores.md#checking-what-a-store-returns)).

#### Structures

A structure is one column of JSON. A condition can only test a structure with `empty` ([ADR 0050](0050-data-stores.md#finding-entities)), so nothing needs to see inside it, and separate tables would add joins for no gain.

The schema doesn't decide how the JSON is written. Plain JSON isn't enough: it has no sets, maps, `DATE_TIME`s or `DURATION`s, and a store isn't told a structure's type, so it has to mark them itself to give them back correctly. A built-in store would settle on one way to do that.

#### What can't be mapped

Every type that a field can have has a column, so the only problems are names, and an `identity` that includes a structure. Collections are equal only if they are the same collection ([ADR 0021](0021-collections.md)), which a database can't check, so that is an error.

The command never leaves a field out, or gives it a type that only works for some values, without saying so.

### Identifiers and identity

**`@id`** is a whole number that the database generates. `AUTOINCREMENT` and an identity column both make sure that a deleted entity's number isn't used again. A store converts it to and from a `string`, and treats one that isn't a number of this kind as an entity that isn't there. `GENERATED ALWAYS` stops another program from choosing one by accident.

An existing database with other keys, such as UUIDs, doesn't need a generated schema. The schema can't be made to use them for now.

**`identity`** becomes a unique index over its fields, in the order they are listed, which also makes finding an entity by its `identity` fast.

None of its columns can be `NULL`, since a field that can be empty can't be part of an `identity`. So an ordinary unique index is enough in both dialects, and SQL's rule that each `NULL` is different never matters.

PostgreSQL can't index a value of more than about 2,700 bytes, once compressed, so storing an entity with a longer `identity` fails.

### Relations

The end that holds a relation's reference ([ADR 0050](0050-data-stores.md#relations)) has a column for it, named after its navigation field. The other end has nothing. The column allows `NULL` if the far end is `0..1`.

- **In the same store,** the column has the type of `@id`, and a foreign key. The foreign key has no `ON DELETE` action, so the database refuses to delete an entity that others still refer to. The interpreter already checks that, and clears optional references before it deletes ([ADR 0035](0035-entity-relationships.md#enforcing-cardinality)), so the foreign key only matters when two changes happen at the same moment. Then the store throws and the program panics, instead of leaving a reference to nothing.
- **In another store,** the column is text, since that store's identifiers can be any `string`, and there is no foreign key. A comment on the line before the column says so, such as `-- "customer" is the @id of a Customer in Billing, so it has no foreign key.`
- **Every reference has an index,** since reading the other end, such as `user.tasks`, finds entities by it. In a one-to-one relation it is a unique index, which stops two changes at the same moment from breaking the relation.
- **`1..*`** can't be expressed, and is left to the interpreter.

A store must therefore only answer `"duplicate"` when the `@identity` index refuses a change. For any other constraint it throws. The names make them easy to tell apart.

PostgreSQL's foreign keys are added after all the tables, so that two entities can refer to each other. SQLite can't add one later, but allows a foreign key to a table that doesn't exist yet.

SQLite only enforces foreign keys on a connection that asks it to, with `PRAGMA foreign_keys = ON`. The SQLite that comes with Node.js does this by default, but other libraries and tools might not.

### Text order

[ADR 0050](0050-data-stores.md#finding-entities) orders `TEXT` by UTF-16 code unit.

- **SQLite** compares the bytes it stores. In a UTF-16 big-endian database those are in Cant's order, so the schema starts with `PRAGMA encoding = 'UTF-16be'`. SQLite ignores that for a database that already exists, without an error, so a store should check the encoding when it starts, as the to-do example does.
- **PostgreSQL** has no UTF-16 encoding. The schema needs a database whose encoding is `UTF8`, and gives each text column the collation `"C"`, which compares exactly and doesn't depend on the server's locale. It orders by code point, which is **almost** Cant's order. They differ only when a character from U+E000 to U+FFFF, such as a full-width `Ａ`, is compared with one above U+FFFF, such as an emoji: PostgreSQL puts `Ａ` first, and Cant puts the emoji first.

So on PostgreSQL, a store can use the column directly for `=`, `!=` and `in`, but for `<` and `orderBy` it has to put those characters after the others itself. This expression gives exactly Cant's order:

```sql
regexp_replace(
  replace("title", U&'\+10FFFF', U&'\+10FFFF\0001'),
  U&'([\E000-\FFFF])', U&'\+10FFFF\\1', 'g'
) COLLATE "C"
```

The schema doesn't add an index for it, because it doesn't know which fields a program sorts by.

PostgreSQL's text also can't contain U+0000, so storing it fails.

### Who uses the schema

The schema is for people who would otherwise write these tables by hand: those who create a database in a deployment step, and those who write a store. A store isn't required to use this layout, and the command can't tell whether it does: `dialect` only says which SQL its database understands.

What keeps the two consistent is that the layout is fixed by this ADR, and that **a store can work out all that it needs from its `EntityShape`**. The table's name, the columns' names and how each value is held follow from the shape alone. What the shape doesn't say, such as which table a reference is to, only affects constraints, which a store never has to know about.

The one thing that depends on more than the shape is a reference's type, which is a number in the same store and text in another. A store can treat both alike: it passes the `id` as a `string`, which both databases convert to the column's type, and converts what it reads to a `string`.

A store that uses a generated schema:

1. **doesn't create tables**, so there is only one source for them;
2. **checks the tables when it starts**, that each entity's table and columns exist, and throws if they don't, so a program that is newer than its database doesn't start ([ADR 0050](0050-data-stores.md#starting-and-stopping));
3. **follows the rules above** for values, `"duplicate"` and the order of text.

A project that commits the schema can check that it is up to date by generating it again and comparing:

```sh
cant generate sql main.cant | diff schema.sql -
```

When this is implemented, the to-do example's store gets a `dialect`, and changes to follow the layout: it reads references as strings, and tells its constraints apart. It can still create its own tables, so that the example runs without a deployment step.

### Where the code goes

The generator is a function from a compiled program, a store and a dialect to text or problems, with no access to files. The command loads the store's module and passes on its dialect. The generator doesn't depend on the command, so a built-in store could call it later. It and the interpreter both need to know which fields an entity stores and their types, which `shapeOf` in the interpreter works out now. That moves to `@dancrumb/cant-shared` ([ADR 0002](0002-share-language-code-in-cant-shared.md)), so that the schema and the shape given to a store can't disagree.

## Deferred

- **Migrations.** The command only creates empty tables. Since its output is deterministic and every index and foreign key has a name, a later command, or an existing tool, can compare two versions.
- **A built-in SQL store.** It would use this layout, and would have to settle how structures are written as JSON.
- **Generating queries** from `find`'s conditions.
- **Other dialects.** MySQL is the likeliest, but it can't index `TEXT` without a length, which Cant's types don't have.
- **Choices in the program**, such as a table's name, another kind of `@id`, or an index for a field that is often searched or sorted by. They would need syntax, or a configuration file.

## Consequences

- A program's tables can be created from its entities, reviewed and committed, and its store doesn't need permission to create them.
- The rules that are easy to get wrong, such as the order of text and how each type is held, are settled in one place, for anyone who writes an SQL store.
- The dialect is declared once, by whoever writes the store, so a schema always suits its store's database. The cost is that every implementation has to have one, even if it doesn't use SQL, and a program whose store has none stops starting until it is added.
- Generating a schema loads the store's module, so its dependencies have to be installed, and any code at the top of the module runs.
- Names are the same in the program and the database. The cost is that they have to be quoted in SQL written by hand, as in `SELECT "title" FROM "Task"`, and that they look unusual beside tables in `snake_case`.
- Renaming an entity or a field changes the schema, and without migrations, the database has to be changed by hand.
- Nothing proves that a store follows the layout. If one doesn't, the program finds out when it starts, if the store checks its tables, or otherwise when it uses them.
- Foreign keys and unique indexes catch changes made at the same moment that the interpreter can't. The cost is that these show up as panics, and that each index makes writing slower.
- Ordering text exactly on PostgreSQL takes an expression that an ordinary index can't help with, so sorting a large table by text is slow unless someone adds an index for it.
- Cant commits to a layout. Once databases use it, changing it means changing them.
