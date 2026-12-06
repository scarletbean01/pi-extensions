# 01: Default omitted `skills:` to `--no-skills` with `inherit_skills` opt-in

**What to build:** Launch Bootstrap **Agents** with no ambient **Skills** (`--no-skills`) whenever a **Persona** omits `skills:`, unless skill inheritance is explicitly opted into via **Persona** frontmatter (`inherit_skills: true`) or Bootstrap configuration (`isolation.inheritSkills: true`). Resolve policy in strict precedence (**Persona** → project configuration → global configuration → `false`), fail closed on malformed or contradictory settings (`skills:` combined with `inherit_skills: true` on the same **Persona**), expose the resolved policy in dry-run previews and newly published factory definitions, and keep standalone legacy `chain`/`team` `request_id` fingerprints unchanged when no override is configured.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Omitting `skills:` on a **Persona** launches Pi with `--no-skills` by default and shows no advertised **Skills** in dry-run preview.
- [ ] Explicit `skills:` allowlists (non-empty or empty) keep working identically, and an explicit `skills:` field on a **Persona** overrides project/global `isolation.inheritSkills: true` cleanly without error.
- [ ] `inherit_skills` in **Persona** frontmatter and `isolation.inheritSkills` in project/global Bootstrap configuration follow strict precedence (**Persona** → project → global → `false`) and omit `--no-skills` when resolved to `true`.
- [ ] Duplicate or non-boolean `inherit_skills` / `isolation.inheritSkills` values fail closed during planning with a clear error naming the source and key.
- [ ] Combining an explicit `skills:` field (empty or non-empty) with `inherit_skills: true` in the same **Persona** fails closed during planning with a clear error naming the **Persona** file and conflicting keys.
- [ ] Dry-run previews surface `inherit_skills` alongside `inherit_extensions` and `inherit_mcp`, and newly published factory definitions record `skills` as `declared` (`[]`) when omitted and not inheriting or `inherit` when `inheritSkills` resolves to `true`.
- [ ] Standalone legacy `chain`/`team` `request_id` fingerprints stay unchanged when isolation stays at defaults and no explicit `skills:` is set, while changing `inherit_skills` differentiates the request fingerprint.
- [ ] Mocked-Host lifecycle tests and isolated real-Pi fake-provider tests verify that omitting `skills:` sends no `<skills>` / `<available_skills>` block while `inherit_skills: true` includes discovered ambient **Skills** (updating any pre-existing tests that asserted omitted `skills:` inherited ambient skills).
