import { sanitizeOperatorText } from "../factory/viewer/sanitize.ts";

export interface FailureTrace {
	last_response?: string;
	provider_error?: string;
}

export function projectFailureTrace(raw: unknown, blockedPaths: readonly string[] = [], redactedTokens: Parameters<typeof sanitizeOperatorText>[3] = []): FailureTrace {
	if (!raw || typeof raw !== "object") return {};
	const record = raw as Record<string, unknown>;
	const trace: FailureTrace = {};
	for (const [key, limit] of [["last_response", 2048], ["provider_error", 1024]] as const) {
		const value = record[key];
		if (typeof value !== "string") continue;
		const safe = sanitizeOperatorText(value, limit, blockedPaths, redactedTokens);
		if (safe) trace[key] = safe;
	}
	return trace;
}
