# 07: The build-and-test blueprint

Spec: `../spec.md` (stories 43)

**What to build:** A new user can start from the smallest useful graph: an agent changes the code, a Command node runs the project's tests, and failures go back to the agent.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] The `build-and-test` blueprint is listed and can be used with `/factory publish --template`
- [ ] It has one builder agent using the `build` Model alias and one Command node that rejects back to it, with at most 3 revisions
- [ ] A failing test run sends the builder back; a command that cannot start does not use up revisions
- [ ] Its instructions tell the builder not to commit or push
- [ ] The test command is clearly marked as the part to replace
- [ ] A run with a fake model and a test command that fails and then passes ends in success
- [ ] The operating guide shows it as the first example
- [ ] Command help, the overview, the manual page, the operating guide and the release notes describe what this ticket adds
