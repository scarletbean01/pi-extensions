# 02: Preserve pre-release launch errors

Spec: `../spec.md` (story 6)

**What to build:** When a **Software factory** **Launch attempt** fails before release and is verified as `proven_not_released`, the original launch error message stays recorded on the attempt instead of being overwritten with `"release permission was never committed"`, so operators see why launch failed in `pi-factory status`, viewer Attention, and Receipts.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] Pre-release failure handling preserves the captured launch error on `proven_not_released` **Launch attempts**, falling back to `"release permission was never committed"` only when no launch error message was recorded
- [ ] `pi-factory status <factory>`, viewer **Attention item**s, and Receipts display the preserved pre-release launch error message (sanitized and bounded)
- [ ] Non-release proof verification, hold state, and automatic non-release **Restart** eligibility remain unchanged
- [ ] Covered via the Factory CLI + Viewer HTTP/SPA seam with a real pre-release launch failure
