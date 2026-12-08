# Prototype: Bootstrap typecheck baseline

Throwaway measurement for [Define the static typecheck gate and zero-install dependency resolution](../../issues/01-define-static-typecheck-gate.md). This branch contains no production changes. `probe.mjs` generates a temporary `tsconfig.json` outside the checkout, invokes a preinstalled `tsc --noEmit`, and removes the temporary directory. It reports each compiler exit without turning the experiment itself into a gate. It does not run the code, install packages, or change Pi settings.

From the prototype branch:

```sh
node .scratch/factory-alignment/prototypes/typecheck/probe.mjs /usr/lib/node_modules/pi
# Pass profile names after the Pi root to rerun a subset, e.g. strict verification.
# TSC=/absolute/path/to/tsc selects another preinstalled compiler.
```

## Observation

Base `e1aac5e`; Node `v26.14.0`; TypeScript `6.0.3`; Pi `1.8.0`; Pi's bundled `@types/node` `22.19.19` (includes `node:sqlite`, but is not a Node 26 declaration set). One local pass, compiler wall times rounded, not a benchmark. The core roots cover `bootstrap.ts`, `coms.ts`, `subagent-widget.ts`, and `bootstrap/`, `factory/`, `subagent-widget/`, omitting test roots/support unless noted. Imports, including type-only imports, are still followed.

| Profile | Diagnostics | Files | Compiler wall time |
| --- | ---: | ---: | ---: |
| Strict, no Pi import aliases (Node types still mapped) | 346 | 21 | 2.77 s |
| Mapped, `strict: false` | 265 | 25 | 4.48 s |
| Mapped, `strict: true`, `skipLibCheck: true`, ESNext/Bundler | 193 | 18 | 4.85 s |
| Same, `skipLibCheck: false` | 193 | 18 | 10.41 s |
| Same, add `erasableSyntaxOnly: true` to the 4.85 s profile | 193 | 18 | 4.72 s |
| Same strict settings with NodeNext resolution/module | 204 | 21 | 4.79 s |
| Strict, `bootstrap/verification.ts` as the only root | 24 | 5 | 1.50 s |
| Strict, include test roots and support | 1,677 | 71 | 9.10 s |

All eight compiler invocations exited `2`. Relaxing strictness did not clear the baseline and changed control-flow analysis. In the strict baseline `bootstrap/worker.ts` contributes 66 diagnostics and `factory/operations.ts` contributes 50. Examples include `lifecycle.ts:2914` passing seven arguments to a method that types eight (`TS2554`), `ownership.ts:19` importing a missing `Topology` export (`TS2305`), and `worker.ts:9` importing a local `.mjs` without a declaration (`TS7016`). The verification-only profile still checks imports in lifecycle and session storage. NodeNext additionally treats package-less `.ts` files as CommonJS for diagnostics on `import.meta` and top-level `await`; Bundler mode is not a substitute for runtime tests.

## What the resolver proves

On this packaged Pi layout, a temporary config with `types: ["node"]`, explicit `typeRoots`, and narrow `paths` aliases reaches real declarations with no npm install or checkout-local `node_modules`. Map Pi AI to the loader's extension view (this supplies the TypeBox-compatible `StringEnum`), and legacy `@sinclair/typebox` to the same packaged `typebox` that the loader aliases. The default entry paths are not a portability contract for all Pi distributions. A runtime executable may exist without its declarations, so validate the files rather than just checking that `pi` runs. The probe deliberately requires the packaged root as an argument; it does not claim to implement compiler or Pi discovery.
