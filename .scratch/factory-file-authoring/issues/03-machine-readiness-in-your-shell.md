# 03: Machine readiness in your shell

Spec: `../spec.md` (stories 12-14, 16, 18, 19)

**What to build:** `validate` lists, separately from validity, what stops this machine from running the graph now.

**Blocked by:** 01 (Validate a definition)

**Status:** ready-for-agent

- [ ] Missing executables, unsupported tool or Node versions, unavailable delegate command-line tools, no reachable Host and missing checkout trust are listed, with the nodes they affect
- [ ] All readiness problems are listed, not just the first
- [ ] The output says that the current shell's environment was judged
- [ ] An unready machine is a warning and exits 0; with `--ready` it exits 1
- [ ] `--json` holds readiness, its problems and its source
- [ ] Tools may be asked for their version; no command from the graph runs
- [ ] Command help, the overview, the manual page, the operating guide and the release notes describe what this ticket adds
