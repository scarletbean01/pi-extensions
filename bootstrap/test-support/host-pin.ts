import type test from "node:test";

/**
 * Return a copy of `env` pinned to `backend`, stripping `HC_TERMINAL_ID` when pinning to `"herdr"`
 * so ambient `hc` terminal variables cannot hijack Herdr-only test fixtures.
 */
export function pinHostEnv(env: NodeJS.ProcessEnv, backend: "herdr" | "hc" = "herdr"): NodeJS.ProcessEnv {
	const next: NodeJS.ProcessEnv = { ...env, PI_BOOTSTRAP_HOST: backend };
	if (backend === "herdr") delete next.HC_TERMINAL_ID;
	return next;
}

function applyProcessHostPin(backend: "herdr" | "hc"): () => void {
	const savedHost = process.env.PI_BOOTSTRAP_HOST;
	const savedHcTerminalId = process.env.HC_TERMINAL_ID;
	process.env.PI_BOOTSTRAP_HOST = backend;
	if (backend === "herdr") delete process.env.HC_TERMINAL_ID;
	return () => {
		if (savedHost === undefined) delete process.env.PI_BOOTSTRAP_HOST;
		else process.env.PI_BOOTSTRAP_HOST = savedHost;
		if (savedHcTerminalId === undefined) delete process.env.HC_TERMINAL_ID;
		else process.env.HC_TERMINAL_ID = savedHcTerminalId;
	};
}

/** Pin `process.env` to `backend` for a single test and restore it in `t.after(...)`. */
export function pinProcessHost(t: test.TestContext, backend: "herdr" | "hc" = "herdr"): void {
	t.after(applyProcessHostPin(backend));
}

/** Pin `process.env` to `backend` for an entire `node:test` file via `before`/`after` hooks. */
export function pinFileHost(
	testModule: { before: typeof test.before; after: typeof test.after },
	backend: "herdr" | "hc" = "herdr",
): void {
	let restore: (() => void) | undefined;
	testModule.before(() => {
		restore = applyProcessHostPin(backend);
	});
	testModule.after(() => {
		restore?.();
	});
}
