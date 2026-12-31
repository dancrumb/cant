# 0049. Secrets

- **Status:** Accepted
- **Date:** 2026-12-30

## Context

Programs need values that mustn't be written in their source, such as API keys, signing keys and database logins. Cant has no way to get one. A top-level constant must be a constant expression ([ADR 0034](0034-top-level-constants.md)), so a secret held in one would be in the source, and in the compiled program ([ADR 0039](0039-compiled-programs.md)).

Where secrets are kept differs from one deployment to another: environment variables on a laptop, a secrets manager in production. A program should say which secrets it needs, and where they come from, without the rest of its code depending on that.

Secrets are also easy to leak by accident. A `TEXT` can be interpolated, logged, stored in an entity, or put in an error's `data`, and nothing marks one that shouldn't be.

Earlier ADRs constrain the design:

- Native code is found when the program starts, and a program whose native code is missing doesn't start ([ADR 0036](0036-native-modules.md)).
- Every error an action can give is in its signature ([ADR 0023](0023-error-handling.md)), so reading a secret that might fail would add an error to every action that uses one.
- An object of a model always has exactly its model's fields ([ADR 0027](0027-object-shapes.md)).

## Decision

The grammar below uses ISO/IEC 14977 EBNF, following the conventions of [ADR 0007](0007-actions.md).

```ebnf
SecretsStoreDeclaration = SecretsStoreKeyword, Identifier, FromKeyword, (ConstantStringLiteral | Name) ;
SecretDeclaration       = SecretKeyword, Identifier, [":", TypeRef], FromKeyword, Name ;
SecretType              = SecretTypeKeyword, ["(", TypeRef, ")"] ;
```

```cant
import cant::Secrets

model DbLogin
    user: TEXT
    password: TEXT

secretsStore Env from Secrets::Environment
secretsStore Vault from "./vault.js"

secret STRIPE_KEY from Env
secret DB_LOGIN: DbLogin from Vault
```

### Secrets stores

A `secretsStore` declaration names a place that secrets come from. After `from` is its implementation, which is one of:

- **A file.** A string names an ECMAScript module, resolved as an action's `native` string is ([ADR 0036](0036-native-modules.md)): as a URL, relative to the declaring Cant module, that must be a local file. The module must export a store with the same name as the declaration, so `./vault.js` exports `Vault`.
- **An export of a Cant module.** A name refers to another `secretsStore`, normally one that an imported module exports, such as `Secrets::Environment`. The two are then the same store. Stores that refer to each other in a cycle are a compile-time error.

A store's implementation is an object with one method, `get`:

```ts
export const Vault = {
  async get(name: string, { signal }: { signal: AbortSignal }): Promise<string | undefined> {
    // …
  },
};
```

`get` is given a secret's name, and returns its value as a `string`, or `undefined` if the store has no such secret, or a `Promise` of either. A store that fails, such as one that can't be reached, throws. It must not put a secret's value in the error it throws, since the interpreter reports the error's message.

A store is native code, so it is trusted completely, as [ADR 0036](0036-native-modules.md#trust) describes.

### The environment store

`cant::Secrets` is a standard library module that exports one store, `Environment`. It gives a secret the value of the environment variable with the same name. A variable that is set but empty counts as missing, since that is what many tools, such as CI systems, give for a secret that isn't set.

### Secrets

A `secret` declaration names one secret, and the store it comes from. The name is the one the store is asked for, exactly as written.

Its type, after a `:`, says how the store's text is read. It is one of:

- **`TEXT`**, the default: the value is the store's text, unchanged.
- **A model:** the text is JSON, and the value is an object of the model (see [Reading JSON](#reading-json)).

Any other type is a compile-time error. The store must be a `secretsStore`, which can also be named directly, as in `secret STRIPE_KEY from Secrets::Environment`.

A secret is a value, and is used by its name, as a constant is. Its type is `SECRET(T)`, where `T` is its declared type. It isn't a constant expression ([ADR 0023](0023-error-handling.md)), so it can't be used in a constant or a trigger source's parameters. A data store's parameters can `reveal` one ([ADR 0050](0050-data-stores.md)). It can't be used in a model field's default either, since the defaults of a secret's own model are worked out while secrets are being read.

Stores and secrets are top-level declarations. Both can be exported and imported ([ADR 0006](0006-imports.md)). A secret shares its namespace's names as a constant does, so it can't have the name of anything else there ([ADR 0034](0034-top-level-constants.md)). A store's name must differ from those of other stores, constants and secrets.

### The `SECRET` type

`SECRET(T)` is the type of a value that is kept secret, where `T` is `TEXT` or a model. `SECRET` alone means `SECRET(TEXT)`.

```cant
action Charge(key: SECRET, amount: NUMBER): VOID
    body
        SendCharge(token := reveal key, amount := amount)

action Connect(login: SECRET(DbLogin)): VOID
    body
        plain := reveal login
        Open(user := plain.user, password := plain.password)
```

`reveal` is the only way to get at the value. It is a prefix operator ([ADR 0019](0019-operators.md)), with the precedence of `isEmpty` and `ignore`, so a field of a revealed object is `(reveal login).user`. It takes a `SECRET(T)` and gives a `T`. Its operand can't be anything else, or an optional that hasn't been checked. Each `reveal` of an object gives a new object, so changing one never changes the secret.

Everything else that could expose a `SECRET` is a compile-time error:

- interpolating it ([ADR 0011](0011-converting-values-to-text.md));
- naming a field or a map's key with it in `[ ]`;
- comparing it, with `==`, `!=`, an ordering operator or `in`;
- testing it with `instanceOf`, or using it as an `UNKNOWN` ([ADR 0033](0033-unknown-type.md));
- reading a field of it.

`SECRET` can be written only as the type of an action's parameter, or as its return type, optional or not. A `SECRET` can't be held in a collection, an object, a model's or an error's field, or a constant. So converting a value to text, storing it or logging it can never reach a secret that is inside it, and the compiler needs no rules for secrets inside other values. A `native` action can't take or return one (see [Deferred](#deferred)).

What `reveal` gives is an ordinary value, and the language no longer protects it. Searching a program for `reveal` finds every place where a secret can escape.

### When secrets are read

The interpreter reads every secret that any module of the program declares when the program starts, before any trigger runs. It loads each store's module, asks each store for its secrets, and reads the JSON of those whose type is a model.

If anything goes wrong, the program doesn't start. The interpreter reports every problem at once, each naming the secret, and never its value:

- a store's module can't be loaded, or doesn't export the store;
- the store throws, or gives something that isn't a `string`;
- the store has no such secret;
- the text isn't JSON, or doesn't fit the model, with every field that is wrong reported on its own.

So using a secret never fails, and no action needs to raise an error for one. A secret that changes while the program runs is only seen when the program is started again.

`cant check` and `cant build` read no secrets. A compiled program ([ADR 0039](0039-compiled-programs.md)) holds each secret's name, type and store, and never a value. `COMPILED_FORMAT` becomes 3.

### Tests

A test run reads no secrets, and never loads a store. A `TestCase` ([ADR 0037](0037-test-case-trigger-source.md)) gives the values it needs in its `secrets` parameter, and revealing a secret that it doesn't give panics ([ADR 0052](0052-running-tests.md)).

### Reading JSON

A secret whose type is a model is read as a JSON object. Each field is read as its type says:

| Field's type | JSON |
| --- | --- |
| `TEXT` | A string |
| `NUMBER` | A number |
| `BOOLEAN` | `true` or `false` |
| `DATE_TIME`, `DURATION` | A string, written as the literal's string is ([ADR 0026](0026-dates-and-times.md)) |
| An enum | The member's value, as its own type is read |
| A model | An object, by these same rules |
| `[T]`, `SET(T)` | An array |
| `{T}` | An object |

- A field that is missing, or `null`, takes its default, or has no value if it is optional. Otherwise, it is a problem.
- Members that the model has no field for are ignored, so a program can use a secret that holds more than it needs.
- A model with a field of any other type, such as `FILE`, `UNKNOWN` or an entity, can't be a secret's type. That is a compile-time error.

### Keywords

`SECRET` and `reveal` are reserved everywhere. `secretsStore`, `secret` and `from` are special only in these declarations, so `secret` can still name a local, as it does in [ADR 0047](0047-math.md).

## Deferred

- **Native actions.** The interpreter can't call a program's own native actions yet. When it can, native code will need a representation of `SECRET` that isn't written out by accident. Until then, using `SECRET` in a native action's signature is a compile-time error, and a program reveals the value it passes.
- **Secrets inside other values**, such as a model with a `SECRET` field.
- **A key that differs from the name**, for stores whose names aren't Cant identifiers, such as `prod/db/login`. Until then, a store can map names itself.
- **Reading a secret again** while the program runs, for secrets that are rotated.

## Consequences

- A program states the secrets it needs in one place, and moving from environment variables to a secrets manager changes one `secretsStore` line.
- A missing or malformed secret is found when the program starts, with every other one, rather than the first time a trigger needs it. The cost is that a program doesn't start without a secret that it declares, or that a module it imports declares, even if nothing would have used it.
- A secret can't be logged, interpolated or stored by accident, since the compiler rejects it. Once revealed, it can be, so this guards against mistakes, not against code that means to leak a secret.
- Actions that use secrets have no extra errors to handle.
- Not holding secrets in objects or collections keeps the rules simple, but several secrets can't be passed as one value, unless they are kept as one secret whose type is a model.
- A store is any object with a `get` method, so one can be written without depending on a Cant package.
- `SECRET` and `reveal` become reserved, which breaks a program that uses either as a name. Programs built with an earlier version need building again.
