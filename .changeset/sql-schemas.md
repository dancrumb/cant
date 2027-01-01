---
"@dancrumb/cant-shared": minor
"@dancrumb/cant-native": minor
"@dancrumb/cant-interpreter": minor
"@dancrumb/cant": minor
---

`cant generate sql` writes the SQL that creates the tables for a data store's entities, for SQLite or PostgreSQL (ADR 0058). It takes an entry module or a compiled program, and writes to standard output or to the file that `-o` names. `--store` chooses a data store if several use SQL.

Every data store implementation must now have a `dialect`, which says which SQL its database uses (ADR 0050). Add `Main.dialect = "sqlite"` to the store's module, where `Main` is the function it exports, or `"postgres"`, or `"none"` if it doesn't use SQL. A program whose store has none doesn't start.
