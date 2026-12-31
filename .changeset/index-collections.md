---
"@dancrumb/cant-interpreter": minor
"@dancrumb/cant": minor
---

`cant run` can now read by index, as in `scores[-1]` and `prices["apples"]`, and change arrays and maps, as in `scores[0] := 10` and `delete prices.apples` (ADR 0021). Changing an object's fields still panics.
