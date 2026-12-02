# 0037 — Zod 4 for output schemas and validation

**Status:** Accepted · **Date:** 2026-12-02 · **Serves:** `PIPE-01`, `PIPE-13`, `INF-01`, `INF-07`

## Context

[0008](0008-inference-backend-interface.md) requires structured model output to be validated against the record's types, retried once with the errors attached, and then failed with the output kept. [0013](0013-local-language-model-server.md) has llama.cpp enforce a JSON Schema during generation, and says the application still validates, because constrained generation guarantees shape, not content.

So every output type needs three things that must agree: a TypeScript type, a JSON Schema the backend can enforce, and a validator the application runs. Written by hand, the three drift apart. The inference interface from slice 2 takes an `OutputSchema<T>` (a name, a JSON Schema and a `validate` function) and deliberately left the choice of library open until extraction needed real schemas.

## Decision

**Output schemas are written in Zod 4.** One Zod schema gives the TypeScript type (`z.infer`), the JSON Schema (`z.toJSONSchema`, which Zod 4 has built in), and the validator (`safeParse`).

- **`zodSchema(name, schema)`** in `#inference` turns a Zod schema into an `OutputSchema<T>`. The JSON Schema is generated once, for the input side of the schema, with no `$schema` key, in the draft-2020-12 form that chat-completions servers accept.
- **Validation issues are reported as paths and messages**, such as `facts[0].kind: Invalid option`, and are sent back to the model on the retry. Zod's messages may quote the rejected value; [0008](0008-inference-backend-interface.md)'s rule that errors never print content already covers them, because the issues of an `InvalidOutputError` are private to it.
- **The `OutputSchema<T>` interface stays.** Adapters and the pipeline depend on it, not on Zod, so a schema written another way still works.
- **Zod is used for model output in the inference and pipeline code.** Whether it also validates HTTP input (with Hono, [0011](0011-http-framework.md)) and configuration files is decided when those are built; nothing here requires it.

## Consequences

- One definition per output type: the type, the enforced schema and the validator cannot drift.
- Some Zod features have no JSON Schema form, such as transforms and custom refinements. They still run in the application's validation but cannot be enforced by the backend. A schema that uses them is validated more strictly than it is constrained, and the retry absorbs the difference.
- The JSON Schema Zod emits uses features some servers handle imperfectly. The conformance test of [0013](0013-local-language-model-server.md) runs on every documented server, so a server that mishandles them is caught before it is documented as supported.
- One more runtime dependency, with no dependencies of its own.

## Alternatives considered

- **Hand-written JSON Schema with a JSON Schema validator** (such as Ajv). The schema is the standard form, but the TypeScript type is written a third time, by hand or by a code generator. Not chosen: the drift this decision exists to prevent.
- **Valibot.** Smaller bundles, and it emits JSON Schema through a separate package. Not chosen: bundle size does not matter on the server, and Zod's built-in conversion is one fewer moving part.
- **TypeBox.** Schemas are JSON Schema objects with static types, a close fit for the backend side. Not chosen: its validation messages are less readable for the correction retry, and Zod is more widely known to contributors.
- **Arktype.** Fast and concise. Not chosen: a smaller ecosystem and a less settled JSON Schema output.
