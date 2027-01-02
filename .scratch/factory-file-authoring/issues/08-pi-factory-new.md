# 08: Start a Factory file with pi-factory new

Spec: `../spec.md` (stories 42-51, 53)

**What to build:** An author runs `pi-factory new [blueprint]` and gets a complete, editable Factory file in `.pi/factory.json`, with long texts in Markdown files beside it.

**Blocked by:** 01 (Validate a definition), 06 (Instructions in Markdown), 07 (The build-and-test blueprint)

**Status:** ready-for-agent

- [ ] With no blueprint named, a terminal shows the available ones with short descriptions and recommends `build-and-test`; project and global blueprints are found by the existing rules
- [ ] A terminal is asked only for the factory name (default: the folder name) and, for `build-and-test`, the test command
- [ ] `--name` and `--test-command` answer those; without a terminal a missing required value is a usage error
- [ ] The test command becomes an executable and arguments without a shell; one that needs a shell is refused with the way to write it
- [ ] If any target file exists, nothing is written; if writing fails part-way, only files this command created are removed
- [ ] The whole graph is written out, with no link to the blueprint and no path from this machine; the protected-test gate placeholder is kept and resolved by `validate`, `apply` and `run`
- [ ] It ends by validating the file, naming any missing Model alias, and printing the next command
- [ ] A test starts in an empty project and reaches a published `v1` using only `new`, `validate` and `apply`
- [ ] Command help, the overview, the manual page, the operating guide and the release notes describe what this ticket adds
