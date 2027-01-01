# 01: Show the real error

Spec: `../spec.md` (stories 1-7)

**What to build:** A failed node shows its recorded error in `status` and `monitor`, once, also after the run was cancelled. Includes the defect where a cancel record of a run with a review loop carries no attempt ID, the status reader requires one, and the evidence reads as damaged.

**Blocked by:** None (can start immediately)

**Status:** done on `main` in `2b26694`

- [x] A cancelled run with a review loop no longer reads as damaged, and identity checks stay strict for run, node, persona and instance
- [x] The recorded error is shown beside the node, sanitised, cut to a sensible length and marked unconfirmed
- [x] Damaged evidence still says so, with what was wrong
- [x] Each cause appears once; problems belonging to no node still appear
- [x] `status --json` only gains fields
