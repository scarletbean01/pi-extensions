# 01: Run independent ladder Nodes in parallel

**What to build:** Let independent Nodes outside review loops use the same ladder-backed Persona concurrently in a Direct Run graph on one checkout. In `warning_only` without active Risk lanes, a Node can retry or climb while a sibling works. Keep ownership of its declared write paths, fence its old Agent before replacement, and prevent new checkout admissions if that Agent cannot be proven stopped. See the [parent spec](../spec.md).

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

- [ ] In the Direct Run fixture, two Nodes with disjoint declared write paths and the same two-rung Persona enter execution before either exits. With one sibling held active at a test barrier, fail the other Node's first Attempt, prove its Agent stopped, and observe the next-rung Agent enter execution before letting the sibling finish. Also cover read-only ladder Nodes.
- [ ] Each Node retains its own ladder history, assignment and outcome. The Join neither starts nor treats a retryable failure as terminal before prerequisites settle; it admits once after both final successes. Existing required checks, failure policy, and Run-wide Attempt cap still apply, including when branches escalate concurrently.
- [ ] A waiting writer with overlapping declared paths cannot enter between a failed Attempt and its replacement, but can enter when the Node settles and ownership is safely released. An Attempt that genuinely overlaps another shared window reports `unknown` attribution without failing merely for that in `warning_only`; an otherwise attributable Attempt during a safely idle gap is not marked `unknown` because of the gap alone.
- [ ] In blocking Write scope, a disjoint peer cannot overlap an active ladder's exclusive observation, including through its rung transition. Blocking violations still fail closed. There is no new opt-in or relaxed verification requirement.
- [ ] With a sibling already admitted, force fencing to fail while the old Agent may still be active. Status exposes `needs_attention`, no replacement starts, Write-path ownership remains held, and no new participating work enters that physical checkout, including otherwise-compatible work from another Run. The already-admitted sibling is not cancelled solely for fencing failure and cannot claim clean attribution for the overlap.
- [ ] Repeated recovery, cancellation, or cleanup does not replay claimed work or clear an uncertain writer without proof. Verified settlement permits new admission again. Cancellation between Attempts prevents a replacement without charging another try.
- [ ] Document when standalone ladder Nodes can overlap and how an uncertain writer affects checkout admission. Use observable worker admission, status, reports, and graph outcomes in tests rather than internal hold fields or elapsed-time benchmarks.
