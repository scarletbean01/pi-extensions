import type test from "node:test";

/**
 * Return a copy of `env` with ambient `HC_TERMINAL_ID` and `PI_BOOTSTRAP_HOST` cleared
 * (so `HERDR_ENV` context selection stays under test), or explicitly pinned when `backend` is passed.
 */
export function pinHostEnv(env: NodeJS.ProcessEnv, backend?: "herdr" | "hc"): NodeJS.ProcessEnv {
	const next: NodeJS.ProcessEnv = { ...env };
	delete next.HC_TERMINAL_ID;
	if (backend === undefined) delete next.PI_BOOTSTRAP_HOST;
	else next.PI_BOOTSTRAP_HOST = backend;
	return next;
}

function applyProcessHostPin(backend?: "herdr" | "hc"): () => void {
	const savedHost = process.env.PI_BOOTSTRAP_HOST;
	const savedHcTerminalId = process.env.HC_TERMINAL_ID;
	delete process.env.HC_TERMINAL_ID;
	if (backend === undefined) delete process.env.PI_BOOTSTRAP_HOST;
	else process.env.PI_BOOTSTRAP_HOST = backend;
	return () => {
		if (savedHost === undefined) delete process.env.PI_BOOTSTRAP_HOST;
		else process.env.PI_BOOTSTRAP_HOST = savedHost;
		if (savedHcTerminalId === undefined) delete process.env.HC_TERMINAL_ID;
		else process.env.HC_TERMINAL_ID = savedHcTerminalId;
	};
}

/** Clear `HC_TERMINAL_ID` / `PI_BOOTSTRAP_HOST` (or pin `backend` when passed) for a single test and restore in `t.after(...)`. */
export function pinProcessHost(t: test.TestContext, backend?: "herdr" | "hc"): void {
	t.after(applyProcessHostPin(backend));
}

/** Clear `HC_TERMINAL_ID` / `PI_BOOTSTRAP_HOST` (or pin `backend` when passed) for an entire `node:test` file via `before`/`after`. */
export function pinFileHost(
	testModule: { before: typeof test.before; after: typeof test.after },
	backend?: "herdr" | "hc",
): void {
	let restore: (() => void) | undefined;
	testModule.before(() => {
		restore = applyProcessHostPin(backend);
	});
	testModule.after(() => {
		restore?.();
	});
}
