# 07: Decide from the CLI

**What to build:** A person answers **Direction requests** and clears uncertain **Capacity holds** from any terminal. See the [spec](../spec.md) (user stories 41-45) and ADR 0021.

**Blocked by:** 03

**Status:** ready-for-review

- [ ] `respond` records a choice, or a decline where allowed, with optional guidance, and the waiting run continues.
- [ ] A choice that needs a new brief, such as answering an exhaustion request, accepts one from a file or standard input.
- [ ] A repeated or late answer is reported the same way as in Pi.
- [ ] `clear` takes a reason and evidence, and needs its own acknowledgement that past effects are unknown. `--yes` alone is not enough.
- [ ] Cases that are awkward to reach end to end are covered through the existing in-process `/factory` command tests.
