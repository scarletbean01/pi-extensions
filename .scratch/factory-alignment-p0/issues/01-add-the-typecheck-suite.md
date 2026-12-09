# 01: Add the `typecheck` suite

**What to build:** A maintainer can run a named `typecheck` suite from the test runner that performs a strict, install-free TypeScript check of production sources against a supported Pi installation's real declarations. It reports `UNVERIFIED` in default mode and fails under `--strict` when the compiler or declarations are missing. Compiler diagnostics fail the suite in both modes. It is not yet part of `all`, because the baseline is not clean. See the Typecheck gate decisions in the [P0 spec](../../factory-alignment/spec-p0.md).

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

- [ ] The runner accepts `typecheck` as a suite name with `deterministic` and `runtime` behavior unchanged; `deterministic` still runs without Pi or `tsc`.
- [ ] The compiler and the packaged Pi root are discovered with explicit overrides for both; declaration paths are validated before the compiler is invoked, and a bad path produces one clear message instead of compiler noise.
- [ ] The check configuration is generated outside the extension checkout: no `package.json`, no checkout-local `node_modules`, no fallback stubs, nothing added to Pi's extension discovery directory.
- [ ] Resolution uses ESM/Bundler settings with explicit mappings for Pi's extension-loader aliases, including Pi AI's extension view and the packaged TypeBox. Strict, no-emit, library checking skipped. Check roots are the production entry points and production sources (with transitive imports) of Bootstrap, factory, coms and the widget; test files and test support are not roots.
- [ ] The suite output names the compiler version and the declaration versions, and states that the Node 22 declarations used do not establish Node 26 coverage.
- [ ] Missing compiler or declarations prints `UNVERIFIED` naming what is missing (default) and fails under `--strict`; real compiler diagnostics fail in both modes. Runner tests cover all of these without invoking the real compiler.
- [ ] Behavior described in `bootstrap/README.md`, `bootstrap/HOST.md`, `docs/factory-guide.md` and `GRAPH-SPEC.md` is updated where this ticket changes it, and stale claims are removed.
