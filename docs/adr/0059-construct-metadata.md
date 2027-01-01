# 0059. Construct metadata

- **Status:** Proposed
- **Date:** 2027-01-01

> This is a skeleton. It sets out the problem and the questions to answer, and decides nothing yet.

## Context

A program can't say anything about its own constructs, such as its actions, triggers, models, fields and enums, that is meant for people or tools outside it. A `//` comment is for those who work on the program, and the compiled program doesn't include it ([ADR 0039](0039-compiled-programs.md)).

[ADR 0057](0057-openapi-documents.md) is the first to need this. An OpenAPI document has places for a description of each operation, parameter, schema and field, but there is nothing to put in them. It doesn't copy `//` comments, since their authors wouldn't expect them to be published.

Questions to settle:

- **What metadata is there?** Only a description, or also others, such as a summary, an example, a tag, or that something is deprecated? Is the set fixed, or can a program add its own?
- **Which constructs can have it?** Only declarations, or also fields, parameters, enum members, errors and a trigger's settings?
- **How is it written?** As a documentation comment, a setting in a construct's block, or an annotation before it?
- **Is its text plain or formatted,** such as Markdown, and can it use constants?
- **What does the compiler check,** such as metadata on a construct that can't have it?
- **Where is it kept?** In the compiled program, so that generators can read it from there, or beside it, as a source map is?
- **Who uses it?** OpenAPI documents, and perhaps the language server, when showing what a name means.
- **Does the program as a whole have metadata,** such as the title and version that `cant generate openapi` takes as options?

## Decision

To be decided.

## Consequences

To be written with the decision.
