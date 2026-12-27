# 03: A failed attempt says when its model was unreachable

**What to build:** When an **Agent** can't start on its model, or its turn ends without a result because of a connection, authentication or quota error, the attempt records that cause and the report shows it. Today it says only that the worker settled without a result. This is useful without ladders and is the evidence ticket 07 relies on. See the spec's *Ladder rules in one place* and *Further Notes*.

**Spec:** [spec.md](../spec.md). User stories: 26 (groundwork).

**Blocked by:** None (can start immediately)

**Status:** done

- [x] Real evidence is captured first: what Pi reports to an extension, after its own retries, for a stopped local endpoint, a rejected credential and a quota error. Any case that can't be reproduced is named in the ticket's notes along with the source used instead.
- [x] The recorded cause separates connection, authentication and quota errors from every other provider error, including context overflow.
- [x] Unclear evidence is never classified as unreachable.
- [x] An error that Pi's own retries recover from leaves no failure cause on a successful attempt.
- [x] Status and the report show the cause in plain words, with no secrets, tokens or raw provider payloads.
- [x] The run's outcome is unchanged: the node still fails as it does today.
- [x] The docs that describe this behaviour are updated, and the deterministic and typecheck suites pass.

## Notes

Captured before classification changes with Pi 1.12.0, `node --test bootstrap/runtime-model-failure.test.ts`, a synthetic key, a fresh Pi home, and loopback endpoints. No real provider or credential was used.

| Case | Extension evidence, with one Pi retry allowed |
| --- | --- |
| Stopped endpoint | Two requests, no `after_provider_response`. Both `agent_end` events had an assistant `stopReason: "error"` and `Connection error.: connect ECONNREFUSED 127.0.0.1:<port>`. |
| Stopped `localhost` endpoint | Chat Completions and Anthropic Messages both reported `Connection error.: AggregateError (ECONNREFUSED)` twice and received no HTTP response. |
| Rejected credential | Chat Completions HTTP 401, `agent_end` assistant error `401: {...,"code":"invalid_api_key"}`, no retry. |
| Anthropic Messages authentication / rate limit | `401 {"type":"error","error":{"type":"authentication_error",...}}` once; `429 {"type":"error","error":{"type":"rate_limit_error",...}}` twice. |
| OpenAI Responses authentication / quota | `bootstrap-fake API error (401): {...,"code":"invalid_api_key"}` and `bootstrap-fake API error (429): {...,"code":"insufficient_quota"}`, one response each. |
| Request startup cannot resolve a credential | Fake key command `!exit 1`; zero HTTP requests, `agent_end` assistant error `API key auth failed for provider bootstrap-fake: Failed to resolve API key ... from shell command: exit 1`. |
| Exhausted quota | HTTP 429, `agent_end` assistant error `429: {...,"type":"insufficient_quota","code":"insufficient_quota"}`, no retry (Pi's non-retryable account-limit rule). |
| Recovered transient limit | HTTP 429 `rate_limit_exceeded`, then HTTP 200 and assistant `stopReason: "stop"`. |
| Context overflow / unrelated server error | HTTP 400 `context_length_exceeded` / two HTTP 503 `server_error` responses, respectively. |

Each probe ended with `agent_settled { aborted: false }`, with no assistant message on that event. Pi's print path did not expose these terminal errors through `agent_before_settle`; `agent_end` exposed the assistant errors before settlement. No production provider or provider-specific error shapes outside the loopback tests were verified. Pi 1.12.0's installed `dist/core/agent-session.js` (`prompt`, `_validateModelAndAuth`) also shows a separate preflight rejection path before `_startRun`. Failures that produce no assistant event on that path remain unclassified; there is no inference from an idle session or missing result alone. Pi AI 1.12.0's installed `dist/api/openai-codex-responses.js` can rewrite usage-limit errors as plain “You have hit your ChatGPT usage limit…” text. That Codex path was not exercised, and plain text without a structured error code remains unclassified.

If a downstream node is still waiting, the manual diagnostic report is refused (including under `fail_fast` while the dependent remains waiting). Status and the refusal still show the model failure.
