# 0009. Triggers

- **Status:** Accepted
- **Date:** 2026-11-14

## Context

Actions ([ADR 0007](0007-actions.md)) describe what to do, but not when to do it. A **trigger** connects an action to something that causes it to run: the program starting, an HTTP request, a message on a queue, an event, or a schedule.

The current grammar only supports `trigger <action> on <identifier>`, with no way to configure the trigger, pass arguments to the action, or restrict who can cause it to run.

## Decision

The grammar below uses ISO/IEC 14977 EBNF, following the conventions of [ADR 0007](0007-actions.md): rule names match [`cant.peggy`](../../packages/shared/src/cant.peggy) where the rule already exists, keywords are `<Name>Keyword` rules, and punctuation is written inline.

### Triggers

A trigger names an action, the source that triggers it, and optionally an indented block of settings:

```ebnf
Trigger         = TriggerKeyword, (QualifiedIdentifier | Identifier), OnKeyword, Identifier,
                  [?indent?, {TriggerSetting}, ?dedent?] ;
TriggerSetting  = AuthBlock | TriggerArguments | SourceParameters | Assertions
                | Endpoint | StatusCode | ReplyBody | ResponseHeaders | ErrorStatuses
                | ?comment? ;
```

```cant
trigger SayHello on Start

trigger SendWelcome on UserCreated
    arguments
        user := @message.user
```

The action can be in another namespace (`trigger accounts::SendWelcome on UserCreated`). The identifier after `on` names the trigger's source. A source is configured by its parameters, such as a queue name or a schedule, which a trigger gives in a `parameters` block ([ADR 0025](0025-trigger-sources.md)). Which sources exist is not decided yet, so the grammar accepts any identifier after `on`.

`Assertions` is the `assertions` block, which only a trigger on the `TestCase` source can have ([ADR 0037](0037-test-case-trigger-source.md)). The settings from `Endpoint` to `ErrorStatuses` are only for a trigger on `HttpRequest` ([ADR 0053](0053-http-requests.md)).

A trigger with no settings has no block, so the existing form `trigger SayHello on Start` stays valid.

The source EBNF also allows key-value metadata lines in a trigger. This ADR leaves them out.

### Arguments

```ebnf
TriggerArguments  = ArgumentsKeyword, ?indent?, {TriggerArgument | ?comment?}, ?dedent? ;
TriggerArgument   = Identifier, ":=", Expression ;
```

`arguments` lists the values passed to the action, one per line. The name on the left of each `:=` is one of the action's parameters ([ADR 0007](0007-actions.md)). Parameters are named, not positional, so arguments can be listed in any order. How arguments are checked against the action's parameters is described in [ADR 0020](0020-action-parameters.md).

A trigger leaves out `arguments` when it would be empty, such as when the action has no parameters, or only optional ones that the trigger does not set. The same applies to a source's `parameters` ([ADR 0025](0025-trigger-sources.md)).

### Authorization

```ebnf
AuthBlock  = AuthKeyword, ?indent?, Expression, ?dedent? ;
```

`auth` holds a single rule: a `BOOLEAN` expression that must be `true` for the trigger to run the action. A rule of any other type is a compile-time error. It can use any operator ([ADR 0019](0019-operators.md)), together with predicates about `@subject`, whoever caused the trigger:

| Predicate | Meaning |
| --- | --- |
| `@subject can "<permission>"` | The subject has the permission |
| `@subject can "<permission>" within <group>` | The subject has the permission within the group |
| `@subject is @anonymous` | The subject is not identified |
| `@subject is @defined` | The subject is identified |
| `@subject is <type>` | The subject is of the given type |
| `@subject is <role> within <group>` | The subject has the role within the group |

`@subject`, `@anonymous` and `@defined` are **built-in values**. A built-in value is written `@<identifier>`, with no space between the `@` and the identifier. The language has a fixed list of them, which [ADR 0024](0024-built-in-values.md) will define. This ADR uses only these three.

[ADR 0010](0010-security.md) defines the predicates' grammar, where subject types, roles, groups and permissions are declared, and how `auth` rules are checked.

```cant
trigger GetInvoice on InvoiceRequested
    auth
        @subject is @defined and (@subject can "invoices:read" or @subject is admin within @message.organization)
    arguments
        invoiceId := @message.invoiceId
```

### Keywords

The setting names `arguments`, `auth`, `parameters` ([ADR 0025](0025-trigger-sources.md)), `assertions` ([ADR 0037](0037-test-case-trigger-source.md)), and `endpoint`, `statusCode`, `body`, `responseHeaders` and `errors` ([ADR 0053](0053-http-requests.md)) are only special inside a trigger's block. Like `into` and `as` in imports ([ADR 0006](0006-imports.md)), they stay usable as identifiers elsewhere. The words used in predicates are described in [ADR 0010](0010-security.md).

## Consequences

- One construct covers every way an action can be started, and the trigger, not the action, says how the action is started.
- Authorization is declared next to the entry point it protects, where it is easy to review.
- Arguments make the mapping from a request, event or message to an action's parameters explicit.
- The parser has to handle another set of contextual keywords.
- The ADR on trigger sources has to add source-specific settings to `TriggerSetting` without breaking the settings defined here.
