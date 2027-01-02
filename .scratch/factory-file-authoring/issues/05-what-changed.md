# 05: What changed

Spec: `../spec.md` (stories 28-33, 54)

**What to build:** Before publishing an update, an operator sees how the definition differs from the current published version, both in `validate` and in the `apply` confirmation.

**Blocked by:** 01 (Validate a definition)

**Status:** ready-for-agent

- [ ] Changes are grouped by node, with added and removed nodes named, and factory-wide settings separate
- [ ] Changes caused by an edited Persona or Model alias are included
- [ ] `validate` says when the factory is not published yet and when nothing differs
- [ ] The `apply` confirmation shows the same list; if the definition changes between asking and publishing, `apply` asks again
- [ ] A long list is cut with a note saying how much is hidden; `--json` in `validate` holds the whole list
- [ ] Replacing a manually made version still needs `--force`, and an unchanged file still publishes and asks nothing
- [ ] `run` with a changed Factory file shows the same list in its confirmation
- [ ] Command help, the overview, the manual page, the operating guide and the release notes describe what this ticket adds
