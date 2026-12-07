# 07: Documentation, release notes, and automated doc-consistency checks

**What to build:** Update all operator and reference documentation for `/bootsteer` and **Steering notes** using canonical `GLOSSARY.md` vocabulary, and extend automated documentation consistency tests so glossary rules and feature descriptions stay accurate.

**Blocked by:** 02 (Interactive `/bootsteer` guided flow and tab completions), 03 (Mid-flight `steer` delivery, `bootstrap_complete` guard, Human wait queuing, and real-Pi verification), 04 (Steering visibility in `/bootgraph`, `bootstrap_status`, `bootstrap_report`, and `/factory inspect`), 05 (Read-only Factory web viewer display for Steering notes), 06 (Post-run Constraint proposal eligibility for consumed Steering notes)

**Status:** ready-for-agent

- [ ] Bootstrap README documents `/bootsteer` (interactive guided flow, inline add, `list`, `cancel`, tab completions, active-run defaulting), **Steering note** lifecycle across Waiting, Running, Parked, **Human wait**, and terminal/Command nodes, authority boundaries, ADR 0005/0009 behavior, and cleanup retention.
- [ ] Factory guide documents **Steering notes** on **Software factory** runs, immutability of **Factory definition versions**, `/factory inspect` visibility, and post-run **Constraint proposal** eligibility for consumed **Steering notes**.
- [ ] Factory web viewer documentation documents read-only **Steering note** display across `live`, `inspect`, and `output` views, `GET`-only guarantees, and `session_dir_removed` degradation.
- [ ] Release notes include a clear entry summarizing `/bootsteer` and **Steering notes** across Direct runs, Software factory runs, `/bootgraph`, and the read-only Factory web viewer.
- [ ] Automated documentation consistency tests verify `/bootsteer` registration and help text, check that updated docs reference **Steering notes** accurately across both `herdr` and `hc` **Host backends**, and enforce `GLOSSARY.md` avoided synonyms (`comment`, `directive`, `prompt patch`) on model-facing descriptions.

Review follow-up (ticket 02): the README sentence "An initial inline token is treated as a `task_id` only when it matches an active steerable run" needs an exception for `list`, which accepts any known run ID, including finished ones.

Review follow-ups (ticket 04): add a test that settles a steered factory run and checks `/factory inspect` still shows its steering (the historical read in factory/operations.ts is untested). Fix HOST.md: the "10 most recent in LLM-facing summaries" wording does not hold for `factory_inspect`, which returns raw JSON with up to 100 notes per run.
