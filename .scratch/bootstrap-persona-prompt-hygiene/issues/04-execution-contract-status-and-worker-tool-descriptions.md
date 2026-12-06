# 04: Clarify execution contract `Attempt status` and trim worker tool descriptions

**What to build:** Align the worker extension's static execution contract and settle reminder with the canonical **Attempt status** definition in `GLOSSARY.md` (`success`, `partial`, `failure`), clarify the alive-versus-terminated reporting boundary, fix the `dependant` typo, and shorten verbose tool/parameter descriptions on `bootstrap_complete`, `bootstrap_read_input`, `bootstrap_verify`, and `bootstrap_request_direction` without changing any parameter schema or validation behavior.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] The static execution contract replaces the two conflicting status lines with one explicit rule matching **Attempt status** (`success`: all required assignment criteria met; `partial`: usable work delivered, non-mandatory criteria unmet, and a dependent requiring success will not start; `failure`: no usable result or a mandatory criterion failed) and fixes `dependant` → `dependent`.
- [ ] The static execution contract removes the contradictory standalone "If you cannot finish, call `bootstrap_complete` with status `failure`" instruction, clarifies that an **Agent** reports tool errors or blockers via `bootstrap_complete` only while still able to act (while unexpected termination is recorded externally), and uses **Agent** rather than *worker* in updated prose.
- [ ] The settle reminder (`agent_before_settle`) aligns with the updated `partial`/`failure` semantics instead of instructing `status: "failure"` for any unfinished work.
- [ ] ADR 0005 prompt prefix order (`basePrompt` → static Bootstrap contract → **Persona** → shared run brief → node-static assignment) and byte-identical `systemPrompt` across loop attempts remain untouched.
- [ ] Descriptions on `bootstrap_complete`, `bootstrap_read_input`, `bootstrap_verify`, and `bootstrap_request_direction` (and verbose shared result-field descriptions) are measurably shorter in serialized characters while every parameter name, TypeBox type, optionality, enum, bound, and runtime validation check remains identical.
- [ ] Worker hook tests and documentation glossary-vocabulary tests pass, preserving required glossary terms (including `fan-out`, `join`, `decision`, and `earlier node`) and avoiding all glossary-prohibited synonyms.
