# 01: Discard an input by what you see

Spec: `../spec.md` (stories 1-7, 10-12, 14, 15, 37, 38, 45-47)

**What to build:** An operator discards (or cancels) a Factory input by naming it as `status` shows it: its queue number as plain digits, its full submission reference, its input ID, or a unique start of either. `/factory discard` in Pi takes the same forms. Matching lives in one shared place that later tickets reuse; storage keeps taking exact IDs.

**Blocked by:** None (can start immediately)

**Status:** done on feat/factory-command-ids

- [x] Each accepted form discards the intended input after confirmation, in `pi-factory` and in `/factory`
- [x] An exact input ID or reference wins; otherwise fewer than eight digits are a queue number; otherwise the text is a start of an input ID or reference
- [x] A form matching several inputs lists them and changes nothing; one matching none says which forms are accepted
- [x] With `--yes`, only a full input ID or full reference is accepted
- [x] The input shown in the confirmation is the one acted on, and changed facts are still re-confirmed
- [x] The confirmation shows the permanent queue number, labelled as such, and the start of the brief
- [x] The `submit` receipt says "Queue number"; JSON field names and exit codes are unchanged
- [x] Help text and the operating guide describe the forms
- [x] A daemon still running the previous version produces the "restart the daemon" message
