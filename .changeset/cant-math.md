---
"@dancrumb/cant-compiler": minor
"@dancrumb/cant-interpreter": minor
"@dancrumb/cant": minor
---

Add `cant::Math` (ADR 0047): `PI` and `E`; `floor`, `ceil`, `trunc`, `round` and `isWhole`; `abs`, `sign`, and `min`, `max` and `sum` of a collection; `sqrt`, `exp` and `log`; `sin`, `cos`, `tan`, `asin`, `acos`, `atan` and `atan2`; and `random` and `randomWhole`. `round` rounds a tie away from zero, as the number is written, so `1.005` rounds to `1.01`. Results that aren't real numbers raise `NotARealNumber`. A `TestCase` takes a `seed`, for random numbers that are the same every run. The interpreter now reads top-level constants, so programs can use their own constants and `Math::PI`.
