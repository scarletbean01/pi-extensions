import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import type { TestContext } from "node:test";

/** Record every file or directory opened while `run` executes. */
export function opened(t: TestContext, run: () => void): string[] {
	const paths: string[] = [];
	const mocks = (["openSync", "readdirSync", "readFileSync"] as const).map(name => {
		const real = fs[name] as (...args: unknown[]) => unknown;
		return t.mock.method(fs, name, ((...args: unknown[]) => {
			if (typeof args[0] === "string") paths.push(args[0]);
			return real(...args);
		}) as never);
	});
	syncBuiltinESMExports();
	try { run(); } finally {
		for (const mock of mocks) mock.mock.restore();
		syncBuiltinESMExports();
	}
	return paths;
}
