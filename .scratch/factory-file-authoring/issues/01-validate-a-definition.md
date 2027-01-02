# 01: Validate a definition

Spec: `../spec.md` (stories 1-13, 18, 19, 52, 53)

**What to build:** An author runs `pi-factory validate [file]` and learns whether the Factory file describes a graph Bootstrap can publish, without publishing it, opening Pi or running the daemon. It reports the first problem in each node, or the first graph-wide problem when every node is sound, as text or JSON. Problems with this machine do not make a definition invalid.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] With no file named, `.pi/factory.json` in the current directory is used
- [ ] Several broken nodes are reported together, one problem each, with node, field path in the file, and message
- [ ] A graph-wide problem is reported only when every node resolved, so problems that follow from another are left out
- [ ] A missing Persona or Model alias is named with the node that uses it
- [ ] Validation uses the same planner as publishing; there is no second set of rules
- [ ] Missing commands, tool versions, Node for Command nodes, a Host and checkout trust do not affect validity; `apply` still refuses for all of them as it does today
- [ ] Exit codes: 0 valid, 1 invalid or unreadable, 2 usage
- [ ] `--json` holds validity and the same problems as the text
- [ ] It works with the daemon down and in an untrusted checkout, runs no command from the graph, calls no model, and leaves the factory store unchanged or absent
- [ ] A folder of broken Factory files, each with its expected problems, is tested; for each one a correction at exactly the reported node and field makes it valid
- [ ] Bundled blueprints and valid fixtures that `validate` accepts are accepted by `apply`; `apply`'s JSON and exit codes are unchanged
- [ ] Command help, the overview, the manual page, the operating guide and the release notes describe what this ticket adds
