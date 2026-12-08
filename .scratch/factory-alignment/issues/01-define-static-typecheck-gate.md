# Define the static typecheck gate and zero-install dependency resolution

Type: prototype
Status: closed
Assignee: scarlet_bean
Blocked by: none

## Question

Node executes this repository with `--experimental-strip-types`, which strips TypeScript annotations without checking types, and [`bootstrap/run-tests.ts`](../../../bootstrap/run-tests.ts) currently runs only `node --test` suites. The host already provides `/usr/bin/tsc` (`TypeScript 6.0.3`) and Pi's packaged dependencies under `/usr/lib/node_modules/pi`, while the extension checkout itself has no `package.json` or `node_modules/`.

Build a throwaway `tsconfig` probe on a `prototype/` branch (following the engineering `prototype` guide) against the current 22.6k-LOC core (`bootstrap.ts`, `bootstrap/`, `factory/`, `coms.ts`, `subagent-widget.ts`) to surface real compiler diagnostics and execution time, then decide with the user:

1. How external module types (`@mariozechner/pi-coding-agent`, `@sinclair/typebox`, Node 26 built-ins including `node:sqlite`) should be resolved without introducing network-dependent install steps or polluting Pi's extension discovery directory.
2. Which files and strictness flags belong in the initial blocking gate versus phased cleanup if existing files surface legacy type errors.
3. Where the `tsc --noEmit` check sits in the verification workflow (inside `bootstrap/run-tests.ts deterministic`, as a separate `typecheck` suite in `run-tests.ts`, or both) and how missing `tsc` / Pi type paths behave under default versus `--strict` test runs.

## Prototype evidence

See the [prototype reproduction command and full results table](https://github.com/scarletbean01/pi-extensions/blob/3d1de42/.scratch/factory-alignment/prototypes/typecheck/README.md) on the `prototype/factory-typecheck-gate` branch, commit `3d1de42`.

The mapped strict core baseline produced 193 diagnostics in 18 files in 4.85 s (265 with `strict: false`; 24 with only `bootstrap/verification.ts` as the root, owing to transitive imports). Bundler resolution with explicit aliases reached the installed Pi declarations without installing packages. Node 26 ran the probe, but Pi supplies `@types/node` 22, including `node:sqlite`.

## Resolution

The operator approved all three recommendations. The P0 spec should carry these decisions:

1. **Use real, preinstalled declarations.** Use a preinstalled `tsc` and the declarations from a supported Pi installation, with explicit overrides for the compiler and packaged Pi root. Generate a temporary config outside the extension checkout and validate the declaration paths before invoking the compiler. Use ESM/Bundler resolution with explicit mappings for Pi’s extension-loader aliases, including Pi AI's extension view and the packaged TypeBox. No package installs, checkout-local `node_modules`, or fallback stubs. Report the compiler and declaration versions; the Node 22 declarations used in the probe include `node:sqlite` but do not establish Node 26 type coverage.
2. **Clear the production baseline before making it blocking.** Check `bootstrap.ts`, `coms.ts`, `subagent-widget.ts`, and production sources under `bootstrap/`, `factory/`, and `subagent-widget/`, including transitive imports. Use `strict: true`, `noEmit: true`, and `skipLibCheck: true`. Defer test files and test support as check roots. Fix the existing diagnostics rather than weakening strictness or preserving an error allowlist. The measured 193 diagnostics are evidence of work required, not a threshold.
3. **Add a named `typecheck` suite to `bootstrap/run-tests.ts` and include it in `all` once the baseline is clean.** Leave `deterministic` runnable without Pi or `tsc`; keep runtime tests as the separate check for actual loader behavior. Missing compiler or supported declarations report `UNVERIFIED` in default mode and fail under `--strict`. Compiler diagnostics fail the suite in either mode once it runs.

This closes the design decision, not the implementation. No gate has shipped.
