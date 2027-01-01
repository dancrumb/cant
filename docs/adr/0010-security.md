# 0010. Security

- **Status:** Accepted
- **Date:** 2026-11-14

## Context

Triggers ([ADR 0009](0009-triggers.md)) can restrict who causes an action to run, using `auth` rules about `@subject`. Those rules refer to subject types, roles, groups and permissions, but nothing yet says where those come from.

We need a security model that says:

- what a **subject** is: who, or what, causes a trigger;
- how a subject is **identified**;
- how subjects are organised into **groups**, and what **roles** they can have in them;
- which **permissions** a group or role grants;
- how a trigger's **authorization** rules use all of the above.

Subjects and groups are kinds of **entity**. Roles are not entities: they are declared on group entities, and represent roles in the application's security model. Entities will be fully described in [ADR 0022](0022-entities.md); this ADR only defines the parts of an entity declaration that concern security, and shows the rest (such as `models` and `expose`) only to give examples context.

## Decision

The grammar below uses ISO/IEC 14977 EBNF, following the conventions of [ADR 0007](0007-actions.md): rule names match [`cant.peggy`](../../packages/shared/src/cant.peggy) where the rule already exists, keywords are `<Name>Keyword` rules, and punctuation is written inline.

### Security in entities

An entity declaration can contain these security lines, in any order, alongside its `models`, `expose` and `hide` blocks ([ADR 0022](0022-entities.md)):

```ebnf
EntitySecurity  = SubjectKeyword | Identity | GroupDefiner | RoleDefiner | MembershipDefiner ;
Identity        = IdentityKeyword, Identifier, {",", Identifier} ;
GroupDefiner    = GroupKeyword, Identifier ;
RoleDefiner     = RoleKeyword, Identifier ;
```

`MembershipDefiner`, the `membership` line, is defined in [ADR 0032](0032-authentication.md).

```cant
model UserRecord
    email: TEXT
    name: TEXT

entity User
    subject
    identity email
    models
        UserRecord
    expose
        @all

model OrganizationRecord
    slug: TEXT

entity Organization
    group organization
    role admin
    role member
    identity slug
    models
        OrganizationRecord
    expose
        @all
```

#### `subject`

`subject` marks an entity as a kind of subject: something that can cause a trigger and be checked by `auth` rules. A program can have several subject entities, such as `User` and `ServiceAccount`. These are the types that `@subject is <type>` refers to.

#### `identity`

`identity` names the fields of an entity that together uniquely identify each instance of it. An entity has at most one `identity` line, and each field it names must be a field of the entity's model, named as it is in the model ([ADR 0022](0022-entities.md)):

```cant
model MembershipRecord
    joined: DATE_TIME

entity Membership
    membership user in organization
    identity organization, user
    models
        MembershipRecord
    expose
        @all

relation Organization[memberships] 1 --- 0..* Membership[organization]
relation User[memberships] 1 --- 0..* Membership[user]
```

`organization` and `user` are navigation fields, which the two relations add to `Membership` ([ADR 0035](0035-entity-relationships.md)). Each reaches exactly one entity, so an identity can name it. The `membership` line makes each `Membership` make its user a member of its organization ([ADR 0032](0032-authentication.md)).

Every field of an identity must always have a value, so that two entities can always be compared by it. Naming a field that can be empty is a compile-time error: an optional field with no default, or a navigation field whose far end isn't `1` ([ADR 0035](0035-entity-relationships.md#identity)). An optional field with a default can be named, since it always has a value ([ADR 0014](0014-optionals.md)):

```cant
model PlaceRecord
    city: TEXT
    country?: TEXT := "US"
    district?: TEXT

entity Place
    identity city, country      // valid: country always has a value
    models
        PlaceRecord

entity District
    identity city, district     // compile-time error: district can be empty
    models
        PlaceRecord
```

For a subject entity, the identity is what an authenticated request is matched against to find the subject, so every subject entity must have an `identity`.

#### `group`

`group` marks an entity as a kind of group, and gives the group kind a name. Each instance of the entity is a group that subjects can be members of. For example, each `Organization` is a group, and the group kind is called `organization`.

#### `role`

`role` declares a role in the application's security model: one that a member can have within a group of this entity's kind. The role itself is not an entity; it is a name that `permissions` declarations and `auth` rules refer to. An entity can declare any number of roles, but only if it also has a `group` line. A `role` in an entity with no `group` is an error, since there would be no group for a member to hold the role in. Role names are scoped to their group kind, so two group kinds can both have an `admin` role.

A subject becomes a member of a group, with roles in it, through a membership entity: an entity with a `membership` line that the program declares and stores, which relates a subject to a group and holds the subject's roles there ([ADR 0032](0032-authentication.md)).

### Permissions

```ebnf
Permissions      = PermissionsKeyword, GroupMembership, ?indent?, {ConstantStringLiteral | ?comment?}, ?dedent? ;
GroupMembership  = Identifier, [HasKeyword, Identifier] ;
```

A `permissions` declaration grants a list of permissions to the members of a group kind, or only to members that have a particular role:

```cant
permissions organization
    "invoices:read"

permissions organization has admin
    "invoices:read"
    "invoices:write"
    "members:invite"
```

- A permission is a string. Its meaning is up to the program; Cant only checks whether a subject has it.
- `permissions <group>` grants the permissions to every member of a group of that kind.
- `permissions <group> has <role>` grants them only to members with that role in the group.
- A permission is held **within a group**: an admin of one organization has `"invoices:write"` in that organization only.
- Grants add up. A subject's permissions in a group are the union of every `permissions` declaration that applies to it there.

### Authorization

```ebnf
AuthBlock      = AuthKeyword, ?indent?, Expression, ?dedent? ;
AuthPredicate  = Subject, ( CanKeyword, ConstantStringLiteral, [WithinKeyword, Group]
                          | IsKeyword, (SubjectType | Identifier, WithinKeyword, Group) ) ;
Group          = Postfix ;
SubjectType    = Identifier | BuiltIn ;
Subject        = "@subject" ;
BuiltIn        = "@", Identifier ;
```

An `auth` block appears in a trigger ([ADR 0009](0009-triggers.md)) and holds one rule. The rule is an expression, and can use any operator ([ADR 0019](0019-operators.md)), but it must have the type `BOOLEAN`. A rule of any other type is a compile-time error. A trigger with no `auth` block lets any subject through, including an anonymous one.

`auth` blocks are handled by the interpreter. Each time a trigger fires, the interpreter:

1. finds `@subject`, the subject that caused the trigger, from the claims the trigger's source gives once it has authenticated the request: the claims name a subject entity and give its `identity` values, and the stored entity with those values is the subject. If there are no claims, or they match no stored subject, the subject is anonymous ([ADR 0032](0032-authentication.md));
2. evaluates the rule, including the group expression in each `within`, and runs the action only if it is `true`.

If the rule is `false`, the action does not run. How the interpreter reports that to the caller, such as with an HTTP 401 or 403 response, is up to the interpreter.

Before the program runs, the compiler validates `auth` rules as far as it can without running them. For example, it reports an error when a rule:

- uses `@subject is <type>` with a type that is not a subject entity;
- refers to a role that no group entity declares, or that the group in `within` cannot have;
- names a group with an expression that is not of a group entity's type;
- checks a permission that no `permissions` declaration grants.

Anything that depends on the request, such as who the subject is, is left to the interpreter.

#### Predicates

| Predicate | Is `true` when |
| --- | --- |
| `@subject is @anonymous` | The subject is anonymous |
| `@subject is @defined` | The subject is not anonymous |
| `@subject is User` | The subject is an instance of the subject entity `User` |
| `@subject is admin within org` | The subject has the role `admin` in the group `org` |
| `@subject can "invoices:read" within org` | The subject has the permission in the group `org` |
| `@subject can "invoices:read"` | The subject has the permission in at least one group |

- A predicate names a group with `within`, followed by an expression whose type is a group entity: an entity with a `group` line. In a trigger, it usually comes from the source's built-ins, as in `within @message.organization` ([ADR 0024](0024-built-in-values.md)). An HTTP request's values are never entities in an `auth` rule, so a rule for one calls an action that finds the group ([ADR 0053](0053-http-requests.md)). In an action, it can be any expression of that type, such as a parameter. Because the group's type is known, the compiler can check that the group's kind has the role a role predicate names.
- The expression is a `Postfix` expression ([ADR 0019](0019-operators.md)), such as a name, a member or a call, so `within` binds more tightly than any operator. A group whose value may be missing follows the usual rules for optionals: it must be checked before it is used ([ADR 0014](0014-optionals.md)).
- An anonymous subject is in no groups, so every `can` and role predicate is `false` for it.
- The permission in a `can` predicate must be a string literal, so that the compiler can check it against the `permissions` declarations. A later version of Cant may allow an expression there.
- Predicates are ordinary `BOOLEAN` expressions. They sit at the same level of precedence as comparisons ([ADR 0019](0019-operators.md)), so they bind more tightly than `and` and `or`, and they can be used in any expression, not only in an `auth` rule. An action can check one in an `if`:

```cant
action ApproveInvoice(invoiceId: TEXT, org: Organization): VOID
    body
        if @subject can "invoices:approve" within org
            // ...
```

- `@subject` is always defined. In an action, it is the subject that caused the trigger that started the action. When there is no such subject, such as for an action started by a trigger that has no subject, `@subject` is `@anonymous`.

```cant
trigger PayInvoice on InvoicePaymentRequested
    auth
        @subject is User and (@subject can "invoices:write" within @message.organization or @subject is admin within @message.organization)
```

#### The type of `@subject`

`@subject` has a built-in type with two fields:

| Field | Type | Holds |
| --- | --- | --- |
| `entityName` | `TEXT` | The name of the subject entity the subject is an instance of, such as `"User"`. When the subject is anonymous, it is `"@anonymous"`. |
| `identityFields` | `[TEXT]` | The names of the fields on that entity's `identity` line, in the order the line lists them, such as `["email"]`. When the subject is anonymous, it is `[]`. |

```cant
"Signed in as a ${@subject.entityName}"  // "Signed in as a User"
```

The type has no name, so it cannot be written in a program, as a parameter's, field's or return type, for example.

`@subject is <type>` narrows `@subject` to that subject entity where it is `true`, as `instanceOf` narrows a value ([ADR 0033](0033-unknown-type.md)). There, `@subject` can be used as an instance of that entity, and its fields can be read:

```cant
if @subject is User
    Greet(name := @subject.name)
```

The same rules apply as for `instanceOf`: narrowing follows the logic of the whole condition, so it also holds on the right of an `and`, as in `@subject is User and @subject.name == "Ada"`, and holds after an early return ([ADR 0016](0016-handling-optional-values.md)). The other predicates, such as `@subject is @defined` or a role predicate, do not narrow `@subject`.

### Keywords

`entity` and `permissions` start top-level declarations, so they are reserved everywhere. The other words in this ADR are only special where they are used, and stay usable as identifiers elsewhere:

- `subject`, `identity`, `group`, `role` and `membership` ([ADR 0032](0032-authentication.md)), in an entity's block;
- `has`, in a `permissions` declaration;
- `can`, `is` and `within`, in a predicate.

`@subject`, `@anonymous` and `@defined` are built-in values, written `@<identifier>` as described in [ADR 0009](0009-triggers.md). The full list of built-in values will be defined in [ADR 0024](0024-built-in-values.md). Because the `@` prefix is reserved for them, they cannot clash with anything a program declares.

## Consequences

- Who can do what is declared in the language, next to the entities and triggers it applies to, rather than in application code.
- Authorization is enforced in one place, the interpreter, before any action runs, so an action never has to check its own caller.
- Many mistakes in `auth` rules, such as a misspelled role or permission, are caught by the compiler rather than when a request is refused.
- Because `auth` rules are ordinary expressions, they can use every operator, and the same predicates can be checked inside an action when a decision depends on more than the trigger.
- Permissions are always scoped to a group, which suits multi-tenant programs but makes "global" permissions (for example, for site administrators) awkward to express.
- Security depends on entities ([ADR 0022](0022-entities.md)) for its subjects and groups, and on [ADR 0032](0032-authentication.md) for authentication and memberships, which leaves how requests are authenticated to trigger sources and the interpreter.
- More contextual keywords make the grammar harder to read and the tokenizer harder to get right, since it has to know which block it is in.
