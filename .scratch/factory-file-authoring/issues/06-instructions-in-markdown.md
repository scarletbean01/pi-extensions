# 06: Instructions in Markdown

Spec: `../spec.md` (stories 34-41, 54)

**What to build:** An author keeps long texts in Markdown files: `sub_task_file` for a node's instructions and `system_prompt_file` for an inline Persona's system prompt.

**Blocked by:** 01 (Validate a definition)

**Status:** ready-for-agent

- [ ] Both fields work in `validate`, `apply`, `run` and Factory blueprints, with paths relative to the file that names them
- [ ] Giving both the text and the file is a problem reported at that field
- [ ] A missing, non-regular, non-UTF-8 or over-long file is a problem reported at that field
- [ ] A path that leaves the checkout, including through a symlink, is refused; for a global blueprint the limit is its own blueprint folder
- [ ] The text is frozen into the published version; stored definitions keep their format
- [ ] Editing the Markdown publishes a new version at the next `apply` and never affects queued or running work
- [ ] Interactive publish in Pi receives blueprints with the text filled in
- [ ] The launch tool that agents use does not gain these fields, and its schema size is unchanged
- [ ] Command help, the overview, the manual page, the operating guide and the release notes describe what this ticket adds
