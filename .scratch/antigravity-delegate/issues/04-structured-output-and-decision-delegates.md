# 04: Structured output and decision delegates

**What to build:** An Antigravity delegate can satisfy a structured Output contract and act as a **Decision node**, approving or rejecting through schema-enforced output, so review loops route on its verdict. See the [spec](../spec.md) (Implementation Decisions: Native schema output; User Stories 35-39).

**Blocked by:** 01, 02

**Status:** done — implemented on main (commits `e2007e2`, `164639e`); verified 2026-12-22 against code, docs and tests

- [x] The declared output schema is passed to `agy`'s schema option and the validated structured object on the terminal event is used as the result; the existing post-harness validation (lengths, counts, artifact paths and hashes) still runs on it.
- [x] A schema-valid approving result settles `approve`; a schema-valid rejecting result settles `reject` and spends exactly one revision through the existing review loop.
- [x] A result that does not match the declared schema fails the attempt as a `protocol` failure with no revision spent.
- [x] Declared artifacts are validated and hashed after the attempt, and a delegate cannot claim files it did not produce.
- [x] `required_checks` is rejected for an Antigravity delegate at normalization and at publication with `[verification_evidence]`.
- [x] `native_schema_output` and `decision_verdicts` are declared true only after an opt-in live check against the real CLI passes (skipped when the flag is off, `agy` is absent, or `agy login --status` fails), and the ticket evidence records what was observed.
- [x] End-to-end tests with a fake `agy` cover approve, reject, schema-invalid and artifact cases; fixture tests cover recorded structured streams.
