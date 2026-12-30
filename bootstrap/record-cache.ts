/** Remembers which saved records were readable, so background status polls do not parse an unchanged one again. */
import { statSync } from "node:fs";
import { assertNoSymlinkPath } from "./session-store.ts";

/** Record path and expected identity to the file signature that last validated. */
export type RecordCache = Map<string, string>;

/**
 * Why the record at `path` cannot be used, or undefined. Only a success is remembered, so a damaged
 * record (or a passing read failure) is checked again on every call.
 */
export function savedRecordError(
	cache: RecordCache | undefined,
	path: string,
	identity: string,
	check: () => string | undefined,
): string | undefined {
	let signature: string;
	try {
		assertNoSymlinkPath(path);
		const stat = statSync(path);
		signature = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
	} catch {
		return check();
	}
	const key = `${path}\0${identity}`;
	if (cache?.get(key) === signature) return undefined;
	const error = check();
	if (error === undefined) cache?.set(key, signature);
	return error;
}
