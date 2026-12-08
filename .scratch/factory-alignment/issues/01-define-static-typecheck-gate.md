# Define the static typecheck gate and zero-install dependency resolution

Type: prototype
Status: open
Blocked by: none

## Question

Node executes this repository with `--experimental-strip-types`, which strips TypeScript annotations without checking types, and [`bootstrap/run-tests.ts`](../../../bootstrap/run-tests.ts) currently runs only `node --test` suites. The host already provides `/usr/bin/tsc` (`TypeScript 6.0.3`) and Pi's packaged dependencies under `/usr/lib/node_modules/pi`, while the extension checkout itself has no `package.json` or `node_modules/`.

Build a throwaway `tsconfig` probe on a `prototype/` branch (following the engineering `prototype` guide) against the current 22.6k-LOC core (`bootstrap.ts`, `bootstrap/`, `factory/`, `coms.ts`, `subagent-widget.ts`) to surface real compiler diagnostics and execution time, then decide with the user:

1. How external module types (`@mariozechner/pi-coding-agent`, `@sinclair/typebox`, Node 26 built-ins including `node:sqlite`) should be resolved without introducing network-dependent install steps or polluting Pi's extension discovery directory.
2. Which files and strictness flags belong in the initial blocking gate versus phased cleanup if existing files surface legacy type errors.
3. Where the `tsc --noEmit` check sits in the verification workflow (inside `bootstrap/run-tests.ts deterministic`, as a separate `typecheck` suite in `run-tests.ts`, or both) and how missing `tsc` / Pi type paths behave under default versus `--strict` test runs.
