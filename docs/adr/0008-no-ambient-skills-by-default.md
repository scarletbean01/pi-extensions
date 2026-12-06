# No ambient skills by default when `skills:` is omitted

Bootstrap personas previously inherited every discovered global and project skill whenever `skills:` was omitted, adding ~3,000+ tokens of ambient skill inventory per turn on typical environments and diverging from `subagent-widget`'s lean no-skills default.

Omitting `skills:` now defaults to no advertised skills (`--no-skills`). Personas and `bootstrap.json` (`inherit_skills: true` / `isolation.inheritSkills: true`) provide an explicit opt-in escape hatch (failing closed if combined with an explicit `skills:` field).

## Considered options

- **Keep ambient skill inheritance as the default and emit only a dry-run warning.** Rejected: leaves every persona without an explicit `skills:` line paying multi-kilobyte prompt overhead by default.

## Consequences

- Personas relying on ambient skills without a `skills:` field must list needed skills explicitly or opt in with `inherit_skills: true` (or `isolation.inheritSkills: true` in `bootstrap.json`).
- Standalone legacy `chain` and `team` plans keep their existing request fingerprints when no skills override is configured.
