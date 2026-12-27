# 04: Personas can declare a ladder, and the dry run shows it

**What to build:** A persona author writes `models: nemochonk x3, opus:high x2`, and the dry run shows the resolved **Model ladder** and the most attempts the run could spend. `/sub --persona` runs such a persona on its first model and says so. Launching a run with a ladder is refused with a clear message until ticket 05. See the spec's *Persona format* and *Run-wide budget*.

**Spec:** [spec.md](../spec.md). User stories: 1–7, 9–15, 18.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Rungs accept aliases or full provider/model IDs, an optional Thinking level and an optional `xN`; no count means one try. Persona `thinking:` applies to rungs without their own level.
- [ ] Planning rejects, naming the persona file, field and entry: both `model:` and `models:`, an empty list, a malformed or zero count, an unknown alias, more than 5 rungs, or more than 10 tries in total.
- [ ] The operator's revision ceiling caps a ladder, counting N tries as N − 1 revisions. Going over it is an error, never a silent trim.
- [ ] The dry run lists each node's rungs with models, Thinking levels and tries, and the worst-case attempts for nodes outside loops.
- [ ] Planning succeeds when a listed model is valid but its server is offline.
- [ ] A changed ladder changes the plan's fingerprint. Plans without ladders keep theirs.
- [ ] `/sub` uses the first rung, its info line says the rest of the ladder is ignored, and `--model` still overrides it.
- [ ] Until later tickets land, launching any ladder is refused, and so are ladder personas in review loops and in Factory publication. Each error says why.
- [ ] The dispatcher tool schemas are unchanged.
- [ ] The docs that describe this behaviour are updated, and the deterministic and typecheck suites pass.
