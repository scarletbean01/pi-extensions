# Research: GitHub CLI & API Automation Surfaces for CI/CD Nodes and Factory Intake/Export

- **Date:** 2026-12-09
- **Local CLI verified:** `/usr/bin/gh` `gh version 2.106.1 (2026-12-04)` (`https://github.com/cli/cli/releases/tag/v2.106.1`)
- **Primary sources:** Local `gh` CLI help/manuals (`gh v2.106.1`), GitHub REST API documentation (`https://docs.github.com/en/rest`), GitHub GraphQL API documentation (`https://docs.github.com/en/graphql`), GitHub Actions documentation (`https://docs.github.com/en/actions`), GitHub Changelog (`https://github.blog/changelog/`), and GitHub CLI manual (`https://cli.github.com/manual`).

---

## Executive Summary

1. **Auth & Token Type Split:** Fine-grained PATs **cannot** currently be granted `checks:read` (`gh run watch --help`, GitHub Checks REST API docs), breaking `gh run watch`, `GET /commits/{ref}/check-runs`, and GraphQL `statusCheckRollup` (used by `gh pr checks`) on private repos. For unattended automation covering all CI/CD and intake/export seams, a **GitHub App installation token** (with `metadata:read`, `issues:read/write`, `pull_requests:read/write`, `contents:write`, `actions:read/write`, `checks:read`, `statuses:read`) is the minimal-privilege primary credential; fine-grained PATs only cover non-Checks surfaces unless paired with a GitHub App or Classic PAT (`repo` scope).
2. **Synchronous Workflow Dispatch Run ID (`return_run_details`):** Since February 19, 2026 (GitHub Changelog) and `gh v2.87.0+` (verified in local `gh v2.106.1`), `POST /repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches` accepts `"return_run_details": true` and returns HTTP `200 OK` with `{ workflow_run_id, run_url, html_url }`. Omitting it (or targeting older GHES instances) returns `204 No Content`, requiring fallback correlation via a unique `inputs` correlation token embedded in the workflow's `run-name` plus `head_sha` and `created` timestamp filtering.
3. **Asynchronous Cancellation:** `POST .../actions/runs/{run_id}/cancel` and `/force-cancel` (`gh run cancel [--force]`) return `202 Accepted` (or `409 Conflict` if already terminal/non-cancellable) and do **not** guarantee immediate remote settlement; callers must poll until `status == "completed"`.
4. **Rate-Limit-Safe Polling:** Prefer REST polling with `ETag` / `If-None-Match` (`304 Not Modified` does **not** consume primary quota), `per_page=100` + `Link` `rel="next"` pagination, and strict `Retry-After` / `x-ratelimit-reset` / 60s+ exponential backoff handling. Never rely solely on `gh` exit code `1` to detect CI failures because `gh` uses exit code `1` for both failed checks and API/network/permission errors.
5. **Idempotent Export:** Upsert draft PRs via `GET /pulls?head={owner}:{branch}&base={base}&state=open` + `POST /pulls` (`draft: true`, recovering `422` race via re-query + `PATCH`), deduplicate timeline summary comments via hidden HTML markers + `PATCH /issues/comments/{id}` (not `gh pr comment --edit-last`, which breaks with multi-purpose bots), and pre-validate inline review comments against active PR diff hunks before calling `POST /pulls/{number}/reviews` so a single out-of-hunk line does not abort the entire batch with `422`.

---

## 1. Non-Interactive Auth & Minimal Scopes

### 1.1 Non-Interactive `gh` Environment & Probing

Verified directly from `gh help environment`, `gh auth status --help`, `gh auth token --help`, and `gh help exit-codes` (`gh version 2.106.1`):

- **Token precedence (github.com, `*.ghe.com`, `github.localhost`):** `GH_TOKEN` > `GITHUB_TOKEN` > stored keyring/config credentials. Setting `GH_TOKEN` or `GITHUB_TOKEN` avoids interactive auth prompts and overrides stored credentials.
- **GitHub Enterprise Server (GHES) precedence:** `GH_ENTERPRISE_TOKEN` > `GITHUB_ENTERPRISE_TOKEN` (used for any host other than `github.com`, `*.ghe.com`, or `github.localhost`).
- **Context & headless hygiene variables:**
  - `GH_HOST`: target hostname when not inferable from local git remotes.
  - `GH_REPO`: `[HOST/]OWNER/REPO` target repository without relying on a local git checkout.
  - `GH_PROMPT_DISABLED=1`: disables all interactive terminal prompts.
  - `GH_NO_UPDATE_NOTIFIER=1` and `GH_NO_EXTENSION_UPDATE_NOTIFIER=1`: prevents 24-hour background version checks printing upgrade notices to `stderr`.
  - `GH_SPINNER_DISABLED=1` and `NO_COLOR=1`: suppresses terminal spinners and ANSI color escapes.
- **Health check (`gh auth status`) caveat:**
  - `gh auth status --active --hostname <host> --no-refresh` checks the active token without attempting an interactive or background refresh.
  - **Exit-code trap (`gh auth status --help`):** Without `--json`, `gh auth status` exits `1` on any auth issue; **with `--json hosts`, it always exits `0` regardless of auth issues unless there is a fatal error.** Automated probes using `--json hosts` MUST inspect the returned JSON status fields rather than trusting exit code `0`.

### 1.2 Minimal Permission Matrix per Operation

Primary sources: [Permissions required for fine-grained personal access tokens](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens), [Permissions required for GitHub Apps](https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps), endpoint docs under [GitHub REST API](https://docs.github.com/en/rest), and local `gh run watch --help` (`v2.106.1`).

*Note: All fine-grained PATs and GitHub Apps automatically require/include **`Metadata: read`** (`metadata:read`) whenever any repository permission is selected.*

| Operation | Primary REST / CLI Surface | GitHub App Permission (Minimal) | Fine-Grained PAT Permission (Minimal) | Classic PAT Scope |
| :--- | :--- | :--- | :--- | :--- |
| **Issue read** | `GET /repos/{o}/{r}/issues/{n}`, `gh issue view` | `Issues: read` | `Issues: read` | `repo` (or `public_repo` for public) |
| **PR read** | `GET /repos/{o}/{r}/pulls/{n}`, `gh pr view` | `Pull requests: read` | `Pull requests: read` | `repo` (or `public_repo`) |
| **Workflow run / job / log read** | `GET /actions/runs/{id}`, `/attempts/{a}`, `/jobs`, `gh run view` | `Actions: read` | `Actions: read` | `repo` |
| **Workflow dispatch & cancel** | `POST /actions/workflows/{id}/dispatches`, `POST /actions/runs/{id}/[force-]cancel`, `gh workflow run`, `gh run cancel` | `Actions: write` | `Actions: write` | `repo` (plus `workflow` scope only if modifying `.github/workflows/*` files via git) |
| **Check runs & check suites read** | `GET /commits/{ref}/check-runs`, GraphQL `statusCheckRollup`, `gh pr checks`, `gh run watch` | `Checks: read` | **Not supported** *(see caveat below)* | `repo` |
| **Commit statuses read** | `GET /commits/{ref}/status`, `/statuses` | `Commit statuses: read` | `Commit statuses: read` | `repo:status` or `repo` |
| **Branch push** | `git push` / Git refs API | `Contents: write` | `Contents: write` | `repo` (plus `workflow` if commit touches `.github/workflows/*`) |
| **Draft PR create / edit** | `POST /pulls`, `PATCH /pulls/{n}`, `gh pr create --draft`, `gh pr edit` | `Pull requests: write` | `Pull requests: write` | `repo` |
| **PR timeline / summary comments** | `POST /issues/{n}/comments`, `PATCH /issues/comments/{id}`, `gh pr comment` | `Pull requests: write` **or** `Issues: write` | `Pull requests: write` **or** `Issues: write` | `repo` |
| **PR reviews & inline review comments** | `POST /pulls/{n}/reviews`, `POST /pulls/{n}/comments`, `PUT /pulls/{n}/reviews/{id}`, `gh pr review` | `Pull requests: write` | `Pull requests: write` | `repo` |

**Critical `checks:read` Fine-Grained PAT Limitation (Primary-Source Verified):**
- Local `gh run watch --help` (`v2.106.1`) explicitly states: *"This command does not support authenticating via fine grained PATs as it is not currently possible to create a PAT with the `checks:read` permission."*
- Official GitHub REST API docs for `GET /repos/{owner}/{repo}/commits/{ref}/check-runs` ([Checks REST API](https://docs.github.com/en/rest/checks/runs#list-check-runs-for-a-git-reference)) list only **GitHub App user access tokens** and **GitHub App installation access tokens** (with `Checks: read`) under fine-grained token types — not fine-grained PATs.
- Consequently, on private repositories, `gh pr checks` and `gh pr view --json statusCheckRollup` also fail with `GraphQL: Resource not accessible by personal access token` when authenticated with a fine-grained PAT (`cli/cli` issues on `statusCheckRollup`).
- **Implication:** Standardize the reference GitHub adapter on a **GitHub App installation token** (short-lived 1-hour tokens, full `checks:read` support, higher rate limits up to 12,500–15,000 req/hr, and clear bot identity separated from human authors).

### 1.3 How Missing Permissions and Expired Tokens Surface

Primary sources: [Troubleshooting the REST API](https://docs.github.com/en/rest/using-the-rest-api/troubleshooting-the-rest-api), [Authenticating to the REST API](https://docs.github.com/en/rest/authentication/authenticating-to-the-rest-api), local `gh help exit-codes` (`v2.106.1`).

- **Expired / revoked / invalid token:**
  - REST returns HTTP **`401 Unauthorized`** with body `{"message": "Bad credentials", ...}`.
  - GraphQL returns HTTP **`401 Unauthorized`** (`Bad credentials`).
  - `gh` CLI returns exit code **`4`** when no credentials are configured for the target host (`gh help exit-codes`), and exit code **`1`** on HTTP `401` responses from API calls.
- **Valid token, missing permission/scope:**
  - REST returns HTTP **`403 Forbidden`** with:
    - `"Resource not accessible by personal access token"` (fine-grained PAT) or `"Resource not accessible by integration"` (GitHub App / Actions `GITHUB_TOKEN`).
    - Response header **`X-Accepted-GitHub-Permissions`** explicitly naming required permissions (comma `,` = logical AND, e.g. `pull_requests=write,contents=read`; semicolon `;` = logical OR).
    - Classic PAT / OAuth responses also carry `X-OAuth-Scopes` and `X-Accepted-OAuth-Scopes`.
  - **Private-repo `404` masking:** GitHub intentionally returns HTTP **`404 Not Found`** (not `403`) when a token lacks repository access or read scope on a private repository, to prevent existence disclosure ([Troubleshooting the REST API](https://docs.github.com/en/rest/using-the-rest-api/troubleshooting-the-rest-api)).
  - **GraphQL `200 OK` error envelope:** GraphQL permission errors frequently arrive inside HTTP **`200 OK`** responses with an `errors[]` array containing `type: "FORBIDDEN"` / `type: "INSUFFICIENT_SCOPES"` or message `"Resource not accessible by personal access token"`. Callers must always parse GraphQL `errors[]`.

---

## 2. Intake Payloads & Deterministic Idempotency Keys

To generate deterministic **Submission references** and normalized **Factory input** briefs without duplicate ingestion or missed edits, pair **immutable database/global IDs** with **explicit version/content coordinates**.

Primary sources: [Issues REST API](https://docs.github.com/en/rest/issues/issues), [Pulls REST API](https://docs.github.com/en/rest/pulls/pulls), [Workflow Runs REST API](https://docs.github.com/en/rest/actions/workflow-runs), [Checks REST API](https://docs.github.com/en/rest/checks/runs), local `gh issue view --help`, `gh pr view --help`, `gh run view --help` (`v2.106.1`).

### 2.1 Fetch Surfaces & Stable Identifiers by Entity

| Intake Source | Preferred Fetch Surface | Immutable Identity Fields | Mutable / Version Coordinates | Recommended Deterministic Submission Key |
| :--- | :--- | :--- | :--- | :--- |
| **Repository** *(namespace anchor)* | `GET /repos/{owner}/{repo}` | `id` (int64), `node_id` | `full_name` *(changes on rename/transfer)* | `repo_id` (include `full_name` as display metadata only) |
| **Issue** | `GET /repos/{o}/{r}/issues/{n}` or `gh issue view <n> --json id,number,title,body,labels,state,updatedAt,comments` | `id` (int64), `node_id` | `number` *(changes on repo transfer)*, `updated_at` *(changes on **any** comment, label, assignee, or state update — not body-only)* | `gh:issue:<repo_id>:<issue_id>:<sha256(canonical_title + "\n" + canonical_body + "\n" + sorted_intake_labels)>` |
| **Pull Request** | `GET /repos/{o}/{r}/pulls/{n}` or `gh pr view <n> --json id,fullDatabaseId,number,headRefOid,baseRefOid,headRefName,baseRefName,title,body,isDraft,updatedAt` | `id` (`fullDatabaseId`), `node_id` | `head.sha` (`headRefOid`), `base.sha` (`baseRefOid`), `updated_at`, `isDraft` | `gh:pr:<repo_id>:<pr_id>:<head_sha>` *(append `:<body_sha256>` if PR description edits must re-trigger intake)* |
| **Failed Workflow Run** | `GET /repos/{o}/{r}/actions/runs/{run_id}/attempts/{attempt}` + `/attempts/{attempt}/jobs`; CLI: `gh run view <id> --attempt <n> --json ... --log-failed` | `id` (`databaseId`), `workflow_id`, `check_suite_id` | `run_number` *(constant across re-runs)*, **`run_attempt`** *(1, 2, ... increments on every re-run)*, `head_sha`, `updated_at` | `gh:run:<repo_id>:<run_id>:attempt-<run_attempt>` |
| **Failed Check Run** | `GET /repos/{o}/{r}/check-runs/{check_run_id}` or `GET /commits/{sha}/check-runs?filter=all` | `id` (unique per execution; re-run allocates a **new** `check_run.id`), `node_id`, `check_suite.id` | `head_sha`, `name`, `external_id`, `completed_at` | `gh:check-run:<repo_id>:<check_run_id>` |

### 2.2 Important Intake Nuances

- **Issue/PR body edits have no monotonic body revision number:** Neither GitHub's REST `GET /issues/{n}` nor `gh issue view --json` exposes a `body_version` integer. Because `updated_at` bumps on unrelated events (new comments, label edits, reactions), keying solely on `updated_at` causes spurious re-submissions. Computing a canonical content hash over normalized `(title, body)` (plus relevant trigger labels if applicable) ensures edits to requirements produce a new deterministic key while noise comments do not.
- **Workflow run re-runs reuse `run_id` and `run_number`:** Re-running a failed workflow run preserves `id` and `run_number` while incrementing `run_attempt` ([Get a workflow run attempt](https://docs.github.com/en/rest/actions/workflow-runs#get-a-workflow-run-attempt)). Fetching `/actions/runs/{run_id}` always reflects the latest attempt; to capture a specific historical failed attempt immutably, fetch `GET /actions/runs/{run_id}/attempts/{attempt_number}` and `GET /actions/runs/{run_id}/attempts/{attempt_number}/jobs`.
- **`gh run view --log-failed` fallback caveats (`gh run view --help`, `v2.106.1`):** Zip-based log retrieval may fail to map jobs to logs, causing `gh` to fall back to per-job API requests; **if more than 25 job logs are missing, `gh run view` fails with an error**, and unattributable log lines are labeled `UNKNOWN STEP`. Furthermore, raw job logs can be huge and contain ANSI/timestamps, so intake briefs should bound/truncate logs and preserve the job ID + step name + `html_url`.

---

## 3. Workflow Trigger & Run Correlation

Primary sources: [Create a workflow dispatch event](https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event), [GitHub Changelog (2026-02-19): Workflow dispatch API now returns run details](https://github.blog/changelog/), [Events that trigger workflows — `workflow_dispatch`](https://docs.github.com/en/actions/writing-workflows/choosing-when-your-workflow-runs/events-that-trigger-workflows#workflow_dispatch), [Cancel a workflow run / Force cancel a workflow run](https://docs.github.com/en/rest/actions/workflow-runs#cancel-a-workflow-run), local `gh workflow run --help` and `gh run cancel --help` (`v2.106.1`).

### 3.1 Triggering (`POST /dispatches` and `gh workflow run`)

- **Endpoint:** `POST /repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches`
  - `workflow_id` may be the numeric workflow ID or filename (e.g., `ci.yml`).
  - Required body: `ref` (branch or tag name containing the workflow file with `on: workflow_dispatch`).
  - Optional `inputs`: up to **25** top-level properties (increased from 10); total input payload ≤ **65,535 characters**.
- **Synchronous Run ID via `return_run_details` (2026 Update):**
  - Passing `"return_run_details": true` causes GitHub to return HTTP **`200 OK`** with:
    ```json
    {
      "workflow_run_id": 1234567890,
      "run_url": "https://api.github.com/repos/OWNER/REPO/actions/runs/1234567890",
      "html_url": "https://github.com/OWNER/REPO/actions/runs/1234567890"
    }
    ```
  - Omitting `return_run_details` or setting it to `false` preserves legacy HTTP **`204 No Content`** with an empty body.
- **`gh workflow run` behavior (`v2.87.0+`, verified on local `v2.106.1`):**
  - `gh workflow run` sends `return_run_details: true` by default and prints the created run URL when available (`gh workflow run --help`: *"The created workflow run URL will be returned if available."*).
  - **CLI gap:** `gh workflow run` has **no `--json` output flag** (`gh workflow run --help`). For strict programmatic capture without scraping stdout, invoke the REST endpoint directly via `gh api -X POST repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches -f ref=... -F return_run_details=true` (or JSON `--input -`).

### 3.2 Reliable Fallback Correlation (When `204 No Content` Occurs)

Older GitHub Enterprise Server versions or non-supporting deployments may still return `204 No Content` (ignoring `return_run_details`). When no synchronous `workflow_run_id` is returned:

1. **Before dispatch:** Resolve `ref` to exact target commit SHA (`expected_sha`) and record UTC timestamp `t0 = now() - 10s` (buffer for minor clock skew).
2. **Primary disambiguator (recommended contract for factory-managed workflows):** Pass a unique correlation nonce (e.g., `inputs.correlation_id = "<uuid>"`) and configure the workflow's top-level `run-name` expression to include it (e.g., `run-name: "Factory CI [${{ inputs.correlation_id }}]"`). GitHub populates `display_title` / `name` on the workflow run object from `run-name`, making correlation exact via a single list query without fetching logs.
3. **Polling query:** `GET /repos/{owner}/{repo}/actions/workflows/{workflow_id}/runs?event=workflow_dispatch&branch={branch}&created=>={t0_iso8601}&per_page=20`
   - Filter matches by `head_sha == expected_sha`, `actor.login == authenticated_actor`, and `display_title` containing `correlation_id`.
   - **Ambiguity hazard without `run-name` token:** If two dispatches target the same `(workflow_id, branch, head_sha, actor)` concurrently without a unique `run-name` correlation token, GitHub's run list API does **not** expose raw `workflow_dispatch` `inputs`, making disambiguation fundamentally non-deterministic.

### 3.3 Cancellation Semantics (`gh run cancel` / `cancel` / `force-cancel`)

- **Standard cancel:** `POST /repos/{owner}/{repo}/actions/runs/{run_id}/cancel` (`gh run cancel <run-id>`)
  - Returns **`202 Accepted`**: cancellation is **asynchronous**. Running steps receive termination signals, and `if: always()` / post-job cleanup steps still execute before the run reaches `status: "completed"`.
- **Force cancel:** `POST /repos/{owner}/{repo}/actions/runs/{run_id}/force-cancel` (`gh run cancel <run-id> --force`)
  - Returns **`202 Accepted`**: cancels the run and **bypasses `always()` conditions**; intended when standard cancel hangs or fails to terminate a run.
- **Conflict response:** Both endpoints return **`409 Conflict`** if the run cannot be cancelled (e.g., already `completed` or not yet in a cancellable state).
- **Settlement rule:** Neither endpoint guarantees immediate remote settlement. Any CI/CD node that requires settled cancellation (e.g., before re-dispatching or releasing a shared environment lock) **must** poll `GET /actions/runs/{run_id}` until `status == "completed"`, and tolerate the benign race where the run finishes with `conclusion == "success"` or `"failure"` before cancellation landed.

---

## 4. Check & Status Polling Under Rate Limits

Primary sources: [Rate limits for the REST API](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api), [Best practices for using the REST API](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api), [Using pagination in the REST API](https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api), [Rate limits and query limits for the GraphQL API](https://docs.github.com/en/graphql/overview/rate-limits-and-node-limits-for-the-graphql-api), [Checks REST API](https://docs.github.com/en/rest/checks/runs), [Commit Statuses REST API](https://docs.github.com/en/rest/commits/statuses), local `gh pr checks --help`, `gh run watch --help`, `gh event listen --help`, `gh api --help` (`v2.106.1`).

### 4.1 Polling & Event Surfaces Comparison

| Surface | Underlying API | Conditional `ETag`/`304` | Pagination | Caveats |
| :--- | :--- | :--- | :--- | :--- |
| **`GET /actions/runs/{id}` & `/jobs`** | REST | Yes (`304` free) | `per_page=100`, `Link` `rel="next"` | Best for single dispatched workflow run; works with `Actions: read` (even fine-grained PAT). |
| **`GET /commits/{ref}/check-runs`** | REST | Yes (`304` free) | `per_page=100`, `Link` `rel="next"`, `filter=latest\|all` | Requires `Checks: read` (GitHub App / Classic PAT; **not fine-grained PAT**). |
| **`GET /commits/{ref}/status` & `/statuses`** | REST | Yes (`304` free) | `per_page=100`, `Link` `rel="next"` | Needed alongside check-runs for legacy CI commit statuses; combined `state` is `pending` when 0 statuses exist! |
| **GraphQL `statusCheckRollup`** | GraphQL (`POST /graphql`) | No (`POST`, always ≥1 point) | Cursor `first: 100, after: $cursor` (`pageInfo`) | Aggregates CheckRuns + StatusContexts in one query; max 500,000 nodes; requires `Checks: read` for CheckRuns on private repos. |
| **`gh pr checks [--json] [--watch]`** | GraphQL `statusCheckRollup` | No | Handled by `gh` | Custom exit code **`8`** = checks pending (`0` = pass, `1` = fail **or** error **or** no checks); `--watch` default interval 10s; fails with fine-grained PAT on private repos. |
| **`gh run watch <id>`** | REST + Checks | No | Handled by `gh` | Default interval 3s; `--exit-status` exits non-zero on failure; explicitly unsupported with fine-grained PATs (`gh run watch --help`). |
| **`gh event listen`** *(Preview)* | CloudEvents stream | N/A (push) | N/A | **Preview, `github.com` only** (no GHES/GHE.com). Emits `com.github.pull_request.check_suite.status.changed.v1`. At-least-once delivery; misses events prior to attach or during disconnect; subscriptions expire in 24h; `--timeout` exits `8`. Useful only as an optional wake-up hint paired with a state read, never sole truth. |

### 4.2 Pagination & Conditional Requests

- **REST Pagination:** Always request `per_page=100` (max for Checks, Actions, Pulls, Issues) and follow the `Link` response header's `rel="next"` URL (`gh api --paginate --slurp` automates this). Never assume a single page covers all check runs or PR comments.
- **Conditional Polling (`ETag` / `If-None-Match`):** Store the `ETag` (or `Last-Modified`) header from each `200 OK` REST poll response and send it in `If-None-Match` (or `If-Modified-Since`) on the next poll. When unchanged, GitHub returns **`304 Not Modified`**, which **does not count against your primary hourly rate limit**. (Note: `gh api --cache <duration>` caches locally for a TTL, whereas explicit `ETag`/`If-None-Match` checks live server state without consuming quota on unchanged polls.)

### 4.3 Primary & Secondary Rate Limits and Backoff

- **Primary Rate Limits (REST):**
  - Authenticated user / PAT / OAuth app: **5,000 requests/hour**.
  - GitHub App installation token: **5,000 requests/hour** base; scales by **+50 req/hr per repository** (when >20 repos) and **+50 req/hr per organization user** (when >20 users), capped at **12,500 req/hr**; fixed **15,000 req/hr** on GitHub Enterprise Cloud organizations.
  - GitHub Actions `GITHUB_TOKEN`: **1,000 requests/hour per repository**.
  - Unauthenticated: **60 requests/hour per IP**.
- **Primary Rate Limits (GraphQL):**
  - **5,000 points/hour** (authenticated user / GitHub App; each query costs ≥1 point based on requested nodes; inspect via `rateLimit { limit cost remaining resetAt }`).
- **Rate-Limit Response Headers:**
  - `x-ratelimit-limit`, `x-ratelimit-remaining`, `x-ratelimit-used`, `x-ratelimit-reset` (UTC epoch seconds), `x-ratelimit-resource` (`core`, `search`, `graphql`, etc.), and `retry-after` (integer seconds, when present).
  - Note: Because GitHub serves requests across multiple regions, `x-ratelimit-remaining` can fluctuate slightly between adjacent responses.
- **Secondary Rate Limits (Abuse / Concurrency Protection):**
  - Max **100 concurrent requests** (shared across REST + GraphQL).
  - Max **900 points/minute** on REST endpoints; max **2,000 points/minute** on GraphQL.
  - Max **80 content-generating requests/minute** and **500/hour** (`POST`, `PATCH`, `PUT`, `DELETE` creating issues/PRs/comments/reviews).
  - GitHub explicitly recommends serializing mutative requests with **≥1 second pause** between writes.
- **Mandatory Backoff Algorithm (HTTP `403` or `429`):**
  1. If `retry-after` header is present: wait at least `retry-after` seconds before retrying.
  2. Else if `x-ratelimit-remaining == 0`: wait until `x-ratelimit-reset` (UTC epoch seconds) + small jitter.
  3. Else (secondary rate limit without `retry-after`): wait at least **60 seconds**, then retry with **exponential backoff + jitter** up to a bounded retry cap before surfacing an infrastructure rate-limit error.

### 4.4 Complete Status & Conclusion Mapping

Primary sources: [Checks REST API](https://docs.github.com/en/rest/checks/runs), [Workflow Runs REST API](https://docs.github.com/en/rest/actions/workflow-runs), [Commit Statuses REST API](https://docs.github.com/en/rest/commits/statuses), local `gh run list --help` and `gh pr checks --help` (`v2.106.1`).

| Normalized CI/CD State | Check Run / Workflow Run `status` | Check Run / Workflow Run `conclusion` | Commit Status `state` | `gh pr checks` `bucket` | Interpretation |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **In Progress / Pending** | `queued`, `in_progress`, `requested`, `waiting`, `pending` | `null` | `pending` | `pending` | Non-terminal; continue polling. *(Note: combined commit status returns `pending` when `total_count == 0`; always verify non-empty checks/statuses.)* |
| **Succeeded** | `completed` | `success` | `success` | `pass` | Terminal pass. |
| **Neutral / Skipped** | `completed` | `neutral`, `skipped` | *(N/A)* | `pass` (`neutral`) / `skipping` (`skipped`) | Terminal non-failure per GitHub branch protection; CI/CD node policy may optionally treat `neutral`/`skipped` as distinct from `success`. |
| **Failed** | `completed` | `failure`, `action_required`, `startup_failure` *(workflow runs)* | `failure` | `fail` | Terminal deterministic failure (`startup_failure` is typically invalid workflow YAML on the candidate branch, though check message for platform outage). |
| **Timed Out** | `completed` | `timed_out` | *(N/A)* | `fail` | Terminal failure (job/step exceeded timeout; policy-configurable whether deterministic code hang vs infra timeout). |
| **Cancelled** | `completed` | `cancelled` | *(N/A)* | `cancel` | Terminal aborted execution; **not** a deterministic code-quality verdict unless cancelled by workflow policy. |
| **Stale / Error (Inconclusive)** | `completed` | `stale` *(GitHub-assigned only)* | `error` *(external CI infra/config error)* | `fail` *(for `error`)* / `cancel` *(check per payload)* | Treat `stale` (superseded run) as non-verdict re-sync trigger and Commit Status `error` as inconclusive/infra unless mapped by policy. |

*(Note: Exact `gh pr checks` Go source mapping of `stale` to `bucket` was not inspected directly in `cli/cli` source; inspect raw `state` / REST `status`+`conclusion` fields rather than relying solely on `bucket`.)*

---

## 5. Idempotent Draft PR & Review-Bundle Export

Primary sources: [Pull Requests REST API](https://docs.github.com/en/rest/pulls/pulls), [Issue Comments REST API](https://docs.github.com/en/rest/issues/comments), [Pull Request Reviews REST API](https://docs.github.com/en/rest/pulls/reviews), [Pull Request Review Comments REST API](https://docs.github.com/en/rest/pulls/comments), local `gh pr create --help`, `gh pr edit --help`, `gh pr list --help`, `gh pr comment --help`, `gh pr ready --help` (`v2.106.1`).

### 5.1 Idempotent Draft PR Create / Update

1. **Pre-push branch:** Push the candidate branch via `git push` (`Contents: write`) before PR creation so `gh pr create` never attempts interactive push/fork prompts.
2. **Lookup existing open PR first:**
   - REST (preferred for fork-safe exactness): `GET /repos/{owner}/{repo}/pulls?head={head_owner}:{branch}&base={base}&state=open`
   - CLI caveat (`gh pr list --help`, `v2.106.1`): `gh pr list --head <branch> --base <base> --state open --json number,id,url,isDraft,headRefOid` explicitly **does not support `<owner>:<branch>` syntax**, whereas REST `head=owner:branch` does.
3. **Create if absent:**
   - REST: `POST /repos/{owner}/{repo}/pulls` with `{ title, head, base, body, draft: true }`.
   - CLI: `gh pr create --draft --head <branch> --base <base> --title <title> --body-file <file>` with `GH_PROMPT_DISABLED=1`. Passing `--head`, `--base`, `--title`, and `--body`/`--body-file` skips all prompts and avoids unintended forking (`gh pr create --help`).
4. **Recover concurrent-create race (`422`):**
   - If another attempt/retry already created an open PR for `(head, base)`, `POST /pulls` returns **`422 Unprocessable Entity`** (`"A pull request already exists for <owner>:<branch>."`) without returning the PR object.
   - Re-query `GET /repos/{owner}/{repo}/pulls?head={head_owner}:{branch}&base={base}&state=open` to obtain `pull_number`.
5. **Update existing PR idempotently:**
   - REST: `PATCH /repos/{owner}/{repo}/pulls/{pull_number}` (updates `title`, `body`, `base`, `state`).
   - CLI: `gh pr edit <number> --title ... --body-file ...`.
   - **Draft-state caveat:** REST `PATCH /pulls/{pull_number}` cannot toggle `draft` on an existing PR. Converting a ready PR back to draft requires GraphQL `convertPullRequestToDraft` or `gh pr ready <number> --undo` (subject to repository plan support; `gh pr ready --help`).

### 5.2 Updating PR Summary / Check Comments Without Duplicates

- **Why `gh pr comment --edit-last --create-if-none` is insufficient:** Local `gh pr comment --help` (`v2.106.1`) documents that `--edit-last` edits *"the last comment of the current user"*. If the same bot/App identity posts multiple logical comment streams (e.g., a CI status card and a review-bundle summary) or another reply intervenes, `--edit-last` overwrites the wrong comment.
- **Deterministic upsert pattern (REST):**
  1. Embed an invisible, machine-parseable HTML comment marker in the body:
     ```markdown
     <!-- factory-export:kind=summary;key=<stable-logical-slot> -->
     ```
  2. Paginate `GET /repos/{owner}/{repo}/issues/{pull_number}/comments?per_page=100` (using `Link` `rel="next"`).
  3. Find the existing comment matching the marker (and optionally `user.id == expected_bot_id`).
  4. If found, call `PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}` with the updated body. If absent, call `POST /repos/{owner}/{repo}/issues/{pull_number}/comments`.
  - Respect secondary rate limits: ≤80 writes/min, ≥1s between mutations.

### 5.3 Inline Line-Level Review Comments & Review Bundles

- **Preferred atomic batch surface:** `POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews`
  - Top-level fields: `commit_id` (explicit PR `HEAD` SHA), `body` (review summary with hidden marker), `event` (`COMMENT`, `REQUEST_CHANGES`, or `APPROVE`), and `comments[]`.
  - Modern inline comment coordinates inside `comments[]` (and standalone `POST /repos/{owner}/{repo}/pulls/{pull_number}/comments`):
    - `path` (required): repository-relative file path.
    - `body` (required): markdown comment text.
    - `line` (required unless standalone `subject_type: "file"`): blob line number in the file diff (for multi-line comments, the **end** line).
    - `side`: `RIGHT` (additions / unchanged diff context) or `LEFT` (deletions).
    - `start_line` & `start_side`: optional multi-line range start (must both be provided together, both inside the same diff hunk, with `start_line < line`).
    - `position`: **deprecated** diff-hunk offset; **cannot** be combined with `line`/`side`/`start_line`/`start_side`.
- **Failure modes (`422 Unprocessable Entity`) and required guardrails:**
  1. **Out-of-hunk line:** Every `line` (and `start_line`) **must** exist in an active diff hunk for `path` at `commit_id`. In `POST /pulls/{number}/reviews`, **one invalid line rejects the entire review batch with `422`**.
     - *Guardrail:* Fetch `GET /repos/{owner}/{repo}/pulls/{pull_number}/files` (paginated) and parse each file's unified diff `patch` hunks before posting. Filter out-of-hunk findings and demote them into the review `body` summary (or standalone file-level `subject_type: "file"` comments on `POST .../pulls/{number}/comments`).
  2. **Stale / force-pushed `commit_id`:** If the PR head moved or force-pushed since analysis, `commit_id` may no longer be in the PR commit graph, causing `422`. Always capture and verify `head.sha` before submitting.
  3. **Self-review prohibition:** GitHub rejects `APPROVE` and `REQUEST_CHANGES` with `422` when the authenticated actor is the PR author. If the same App/PAT both creates the draft PR and posts automated review bundles, use `event: "COMMENT"` (or separate author vs reviewer GitHub App identities).
  4. **Dangling `PENDING` review trap:** Omitting `event` creates a `PENDING` draft review invisible to others, and submitting via `POST .../reviews/{id}/events` without `event` also fails with `422`. Always pass an explicit `event` (`COMMENT` / `REQUEST_CHANGES` / `APPROVE`) in `POST .../reviews`.
  5. **Idempotency across retries/revisions:**
     - Reviews cannot have their inline comment list atomically replaced via `PUT`; `PUT /repos/{owner}/{repo}/pulls/{pull_number}/reviews/{review_id}` updates **only** the review summary `body`.
     - To avoid duplicate inline comments across retries on the same `commit_id`, fetch existing review comments (`GET /repos/{owner}/{repo}/pulls/{pull_number}/comments?per_page=100`) and deduplicate by `(commit_id, path, line, side, finding_fingerprint_marker)` before calling `POST .../reviews`.
     - On a new revision (`head_sha` changed), dismiss obsolete blocking reviews (`REQUEST_CHANGES`) via `PUT /repos/{owner}/{repo}/pulls/{pull_number}/reviews/{review_id}/dismissals` (`{ "message": "..." }`) when appropriate, and tag new reviews with the revision `commit_id` + bundle marker.

---

## 6. Error Taxonomy: Decision-Node Rejections vs Non-Budget Infrastructure Errors

A core architectural requirement for the CI/CD node is separating **deterministic check failures** (which legitimately feed a **Decision node** rejection verdict and spend a revision-loop attempt) from **infrastructure, auth, rate-limit, and contract errors** (which must retry or fail-fast **without** consuming revision budget).

### 6.1 Critical `gh` CLI Exit-Code Hazard

From local `gh help exit-codes`, `gh pr checks --help`, `gh run watch --help`, `gh run view --help`, and `gh event listen --help` (`v2.106.1`):

- Exit `0`: success (or `gh auth status --json` even when auth is broken!).
- Exit `1`: **overloaded** — returned for *both* deterministic check failures (`gh pr checks`, `gh run watch --exit-status`, `gh run view --exit-status`) **and** generic API / HTTP 401 / 403 / 404 / 422 / 5xx / network errors, as well as `gh pr checks` when zero checks are reported.
- Exit `2`: local command cancellation (e.g., SIGINT).
- Exit `4`: missing authentication.
- Exit `8`: pending checks (`gh pr checks`) or listen timeout (`gh event listen --timeout`).

**Rule:** The GitHub CI/CD adapter **must never** classify a Decision-node rejection solely from `gh` exit code `1`. It must inspect structured JSON fields (`status`, `conclusion`, `state`) or HTTP status codes + response bodies.

### 6.2 Classification Matrix

| Class | Exact GitHub / `gh` Signals | Budget Impact | Adapter Action |
| :--- | :--- | :--- | :--- |
| **1. Deterministic CI / Check Failure** *(Decision Rejection)* | Completed Workflow Run / Check Run with `status == "completed"` and `conclusion` in `{failure, action_required, timed_out, startup_failure*}`; Commit Status `state == "failure"`. | **Spends revision budget** (routes to Decision node rejection with failed job/check metadata + bounded logs). | Emit structured failure evidence (`run_id`, `run_attempt`, `check_run_id`, `head_sha`, failed jobs/steps, `html_url`). *(*Note: inspect `startup_failure` error text if platform incident suspected.)* |
| **2. Non-Terminal / In-Progress** | `status` in `{queued, in_progress, requested, waiting, pending}`; Commit Status `pending`; `gh pr checks` exit `8`. | **No budget spent** (still executing). | Continue conditional (`ETag`) polling until terminal or node execution deadline. |
| **3. Inconclusive / Superseded / External Cancel** | `conclusion` in `{cancelled, stale}`; Commit Status `state == "error"`; `gh` exit `2` (local cancel); zero checks reported while expected. | **No revision budget spent** (by default). | Re-sync against current `head_sha` (for `stale`), surface inconclusive/cancelled state to orchestrator without blaming candidate code. |
| **4. Auth & Permission Error** *(Non-retryable Infra)* | HTTP `401` (`Bad credentials`), HTTP `403` (`Resource not accessible by personal access token` / `integration`, check `X-Accepted-GitHub-Permissions`), HTTP `404` on known-existing private repo, GraphQL `errors[].type` in `{FORBIDDEN, INSUFFICIENT_SCOPES}`, `gh` exit `4`. | **No revision budget spent.** | Fail node immediately as `auth_error` / `permission_error` with missing permission header surfaced to operator; do not retry blindly (except refreshing an expiring GitHub App installation token on `401`). |
| **5. Rate Limit Error** *(Retryable Infra)* | HTTP `403` with `x-ratelimit-remaining: 0` or secondary rate-limit message; HTTP `429 Too Many Requests`; GraphQL `RATE_LIMITED`. | **No revision budget spent.** | Sleep per `retry-after` → `x-ratelimit-reset` → ≥60s exponential backoff; if backoff exceeds node deadline, fail as `rate_limited` infrastructure error. |
| **6. Transient Platform / Transport Error** *(Retryable Infra)* | HTTP `500`, `502`, `503`, `504`; TCP/TLS/DNS/read timeouts; connection reset. | **No revision budget spent.** | Bounded exponential backoff with jitter; if exhausted, fail as `provider_unavailable` infrastructure error. |
| **7. Request / Contract Validation Error** *(Adapter / Config Bug)* | HTTP `400`, `422` (unknown workflow input, missing `workflow_dispatch` trigger, out-of-hunk inline comment, self-approval attempt, duplicate PR race), `409 Conflict` on cancel. | **No revision budget spent.** | Apply known recovery (`422` duplicate PR → lookup+PATCH; `409` cancel → inspect terminal run state; `422` out-of-hunk → demote to summary); otherwise fail as `contract_error`. |

---

## Primary Source Index

1. Local `/usr/bin/gh` binary (`gh version 2.106.1 (2026-12-04)`):
   - `gh help environment`, `gh help exit-codes`
   - `gh auth status --help`, `gh auth token --help`
   - `gh workflow run --help`, `gh run list --help`, `gh run view --help`, `gh run watch --help`, `gh run cancel --help`
   - `gh pr checks --help`, `gh pr create --help`, `gh pr edit --help`, `gh pr list --help`, `gh pr view --help`, `gh pr comment --help`, `gh pr review --help`, `gh pr ready --help`
   - `gh issue view --help`, `gh api --help`, `gh event --help`, `gh event listen --help`
2. GitHub REST API — Actions Workflows (`Create a workflow dispatch event`, `return_run_details`): https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event
3. GitHub Changelog (2026-02-19) — Workflow dispatch API `return_run_details` & `gh v2.87.0`: https://github.blog/changelog/
4. GitHub REST API — Actions Workflow Runs (`Get a workflow run`, `Get a workflow run attempt`, `Cancel`, `Force cancel`): https://docs.github.com/en/rest/actions/workflow-runs
5. GitHub Actions — Events that trigger workflows (`workflow_dispatch` input limits): https://docs.github.com/en/actions/writing-workflows/choosing-when-your-workflow-runs/events-that-trigger-workflows#workflow_dispatch
6. GitHub REST API — Checks (`List check runs for a Git reference`, statuses & conclusions, token types): https://docs.github.com/en/rest/checks/runs
7. GitHub REST API — Commit Statuses (`Get the combined status`, `List commit statuses`): https://docs.github.com/en/rest/commits/statuses
8. GitHub REST API — Authentication & Fine-Grained Permissions:
   - https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens
   - https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps
   - https://docs.github.com/en/rest/using-the-rest-api/troubleshooting-the-rest-api
9. GitHub REST API — Rate Limits, Best Practices & Pagination:
   - https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
   - https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api
   - https://docs.github.com/en/rest/using-the-rest-api/using-pagination-in-the-rest-api
10. GitHub GraphQL API — Rate Limits & Query Limits: https://docs.github.com/en/graphql/overview/rate-limits-and-node-limits-for-the-graphql-api
11. GitHub REST API — Pull Requests, Reviews, Review Comments & Issue Comments:
    - https://docs.github.com/en/rest/pulls/pulls
    - https://docs.github.com/en/rest/pulls/reviews
    - https://docs.github.com/en/rest/pulls/comments
    - https://docs.github.com/en/rest/issues/comments
