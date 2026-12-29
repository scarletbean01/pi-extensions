# Separate ladder ownership from checkout observation

Status: accepted design, not yet implemented.

[ADR 0020](0020-climb-a-persona-model-ladder-before-persona-fallback.md) keeps every rung of a Node's Model ladder on the same checkout. We will keep Write-path ownership across retries and through Loop body finalization without holding that checkout exclusively just because a Node has a ladder. This lets independent branches, including separate review loops and Nodes using the same Persona, overlap without weakening strict evidence policies.

- Use shared, per-Attempt checkout observation in `warning_only` when Risk lanes do not require exclusivity. Once an Agent is safely parked or proven stopped, a branch waiting for review or a replacement does not hold an observation window. Report actual overlap as unknown attribution; disjoint declarations do not prove what an Agent wrote.
- Keep existing exclusivity for blocking Write scope and active Risk lanes. Use the same rules within Direct and Factory runs, with no new opt-in or downgrade to published modes. Factory checkout reservations still exclude other Factory runs.
- Never start a replacement until its predecessor is proven stopped. If a writer may survive and cannot be fenced, keep the Node at `needs_attention` with its ownership held and prevent new participating work on the checkout until it is safe. Do not cancel work already admitted solely because fencing failed, or claim clean attribution for Attempts that overlapped the uncertain writer.

Keeping the current exclusive hold for every ladder is simpler but serializes even read-only branches. Treating declared paths as sufficient for blocking attribution would give more parallelism but would mistake advisory ownership for enforcement. We are not adopting either approach.
