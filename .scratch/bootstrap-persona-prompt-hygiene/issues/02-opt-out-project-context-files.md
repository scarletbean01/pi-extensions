# 02: Opt-out project context files (`context_files: false` / `--no-context-files`)

**What to build:** Allow **Personas** and Bootstrap configurations to opt out of Pi's automatic repository context-file loading (`AGENTS.md` / `CLAUDE.md`) while keeping context files loaded by default so existing **Personas** are unaffected. Support `context_files` in **Persona** frontmatter and `isolation.contextFiles` in project/global Bootstrap configuration (precedence: **Persona** → project → global → `true`), pass `--no-context-files` when resolved to `false`, surface the policy in dry-run previews, request fingerprints, and newly published factory definitions, and keep `bootstrap_generate`'s dispatcher tool schema unchanged.

**Blocked by:** 01: Default omitted `skills:` to `--no-skills` with `inherit_skills` opt-in

**Status:** ready-for-agent

- [ ] **Personas** omitting `context_files` continue loading repository context files by default (no `--no-context-files` flag passed).
- [ ] Setting `context_files: false` in **Persona** frontmatter or `isolation.contextFiles: false` in Bootstrap configuration passes `--no-context-files` in the generated Pi launcher.
- [ ] Strict precedence holds (**Persona** → project configuration → global configuration → `true`), so a coding **Persona** with `context_files: true` can opt back in under a project configured with `isolation.contextFiles: false`.
- [ ] Duplicate or non-boolean `context_files` / `isolation.contextFiles` values fail closed during planning with a clear error naming the source and key.
- [ ] Dry-run previews surface `context_files` alongside the other isolation flags, newly published factory definitions record `context_files` (`disabled` or `inherit`), and `bootstrap_generate`'s dispatcher tool schema does not add a `context_files` parameter.
- [ ] Standalone legacy `chain`/`team` `request_id` fingerprints stay unchanged when `context_files` remains at its `true` default, and change when `context_files: false` is resolved.
- [ ] Mocked-Host lifecycle tests and isolated real-Pi fake-provider tests verify that a **Persona** with `context_files: false` sends no `<project_context>` block even when `AGENTS.md` exists in the project directory, while default **Personas** still load `AGENTS.md`.
