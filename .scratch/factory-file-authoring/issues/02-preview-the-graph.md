# 02: Preview the graph

Spec: `../spec.md` (stories 20-27)

**What to build:** `validate` also shows what the graph will do, so a person can approve a workflow without reading JSON.

**Blocked by:** 01 (Validate a definition)

**Status:** ready-for-agent

- [ ] The graph is drawn as `status` draws it
- [ ] Each node has one line: kind, Persona, model or model ladder, Write scope and what it waits for
- [ ] Review loops with their limits, time limits, worst-case attempts and planning warnings are shown
- [ ] `--verbose` adds instructions, tools and output contracts
- [ ] `--json` holds the full preview whether or not `--verbose` is given
- [ ] An invalid file still shows the parts that resolved reliably, marked as incomplete
- [ ] Text from the file cannot send control characters to the terminal
- [ ] Command help, the overview, the manual page, the operating guide and the release notes describe what this ticket adds
