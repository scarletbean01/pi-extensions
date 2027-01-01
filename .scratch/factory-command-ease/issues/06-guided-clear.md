# 06: Guided clear

Spec: `../spec.md` (stories 39-44)

**What to build:** `clear` checks eligibility before anything else. In a terminal it then asks for the reason, what was checked and, as acknowledgement that past effects are unknown, the factory name. Without a factory it offers only eligible holds.

**Blocked by:** 03 (Arrow-key chooser for discard)

**Status:** ready-for-agent

- [ ] An ineligible hold is refused before any prompt, also when flags are given, with the reason for each held factory
- [ ] In a terminal only the missing values are asked for, with no default text
- [ ] Anything other than the factory name at the acknowledgement changes nothing
- [ ] Without a terminal every flag is still required, and `--yes` alone never clears
- [ ] The existing recheck of authority and eligibility after confirmation still applies
- [ ] Help text and the settlement documentation are updated
