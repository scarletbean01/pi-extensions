# 03: The receipt command

Spec: `../spec.md` (stories 18-20, 28-30)

**What to build:** `pi-factory receipt <factory> <input>` shows what happened to one Factory input: brief, state, outcome and each run with its node results and errors. It is read-only and works with the daemon down. `/factory receipt` accepts the same short forms.

**Blocked by:** `factory-command-ease` 01 (Discard an input by what you see)

**Status:** ready-for-agent

- [ ] Readable text by default, `--json` for scripts
- [ ] Queue number, reference, input ID and unique starts all work, including for finished and discarded inputs; ambiguity lists the matches
- [ ] Works with the daemon down and changes nothing
- [ ] Without a terminal and without an input it fails with usage text
- [ ] `/factory receipt` accepts the same forms
- [ ] Help text and the operating guide are updated
