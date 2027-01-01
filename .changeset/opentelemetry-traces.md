---
"@dancrumb/cant-interpreter": minor
"@dancrumb/cant": minor
---

`cant run` can record OpenTelemetry traces (ADR 0056):

- Each `Start` trigger, HTTP request and data store call has a span. A request's `traceparent` is continued, and a store's own code can see the active span.
- OpenTelemetry's standard variables turn it on, such as `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318`. It needs `@opentelemetry/sdk-node`, which isn't installed with `cant`.
- No values are recorded, such as bodies, queries, secrets, what an entity holds, or the message of a panic.
- `cant test` never records traces.

Cant now needs Node.js 22.15 or later.
