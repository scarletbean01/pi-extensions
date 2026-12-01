# Stable prompt prefix before persona, and immutable system prompt across loop attempts

Bootstrap agents previously put the persona text ahead of Pi's default prompt and injected run IDs, handoff IDs, revision directives, and peer results directly into `systemPrompt`. That prevented KV-cache prefix reuse across nodes using different personas on the same model, and mutating `systemPrompt` on revision attempts invalidated the entire cached history of a parked loop-body agent.

We order `systemPrompt` strictly from most static to most volatile (`basePrompt` → static Bootstrap contract → `persona` → shared run brief → node-static assignment) and keep `systemPrompt` byte-identical across all attempts of a parked loop node. All per-attempt and per-handoff data (`attempt_id`, accepted handoff metadata, revision directives, review history, and peer results) is appended in the turn's trigger or revision message instead.

## Considered options

- **Keep `persona` at token 0 ahead of `basePrompt`.** Rejected: preserves persona primacy at the top of the prompt, but sacrifices ~1.5–2k tokens of shared prefix caching across different personas (`scout`, `implementer`, `reviewer`) sharing one model.
- **Continue mutating `systemPrompt` on attempt 2+.** Rejected: mutating position 0 forces providers to re-prefill the entire prior attempt's conversation history as uncached input on every revision.

## Consequences

- Provider-request prompt tests (`runtime-provider-request.test.ts`) and docs stating persona precedes Pi's default prompt must be updated to match the new prefix order.
- Revision attempts reuse the parked agent's prior KV cache instead of paying uncached prefill on attempt 1's transcript.
