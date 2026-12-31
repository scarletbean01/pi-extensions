# 02: Show runs that need you

**What to build:** a **Run** that is waiting for a person reads as `needs you` in `status` and `monitor`, not as uncertain or damaged evidence. The operator sees which node is waiting, what it asks and, when a **Direction request** is pending (including one raised by a used-up revision loop), the `pi-factory respond` command that answers it. See `../spec.md`, user stories 13 to 17.

**Blocked by:** 01 (Show how the last run ended).

**Status:** ready-for-agent

- [ ] A run whose revision loop is used up shows `needs you` in the list and single-factory views, with no `uncertain` or `DAMAGED EVIDENCE` wording for that cause.
- [ ] The **Attention item** names the node and its question, and shows the `respond` command with the factory and request ID filled in when a request is pending.
- [ ] A run that needs a person with no pending request says why and where to look, and prints no `respond` command.
- [ ] The printed command, run with one of the offered choices, is accepted.
- [ ] Damaged, missing or contradictory evidence still reads as uncertain.
- [ ] `status --json` carries the same facts.
- [ ] The web viewer's wording is unchanged.
