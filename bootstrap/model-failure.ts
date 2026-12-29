import { isRecord } from "./session-store.ts";

const labels = {
	connection: "Could not connect to the model provider",
	authentication: "Model provider authentication failed",
	quota: "Model provider usage quota or rate limit reached",
} as const;

export type ModelFailureCause = keyof typeof labels;

export function modelFailureLabel(cause: ModelFailureCause): string {
	return labels[cause];
}

export function readModelFailureCause(value: unknown): ModelFailureCause | undefined {
	if (value === "connection" || value === "authentication" || value === "quota") return value;
}

const AUTH_CODES = ["invalid_api_key"];
const QUOTA_CODES = ["insufficient_quota", "rate_limit_exceeded"];

function hasCode(code: unknown): boolean {
	return code !== undefined && code !== null && code !== "";
}

// Error-message wording recognized in Pi AI 1.12's utils/overflow.js. Here it only vetoes
// a quota classification: a contradictory rate-limit label doesn't cancel the overflow evidence.
const OVERFLOW_WORDING = [
	/prompt (?:is )?too long|prompt exceeds max length|input is too long for requested model/i,
	/\brequest_too_large\b|decoded body exceeds \d+ bytes/i,
	/exceeds the context window|context window (?:exceeded|exceeds limit)|exceeds the available context size/i,
	/exceeds (?:the )?(?:model'?s )?maximum context length(?: of [\d,]+ tokens?|\s*\([\d,]+\))/i,
	/input token count.*exceeds the maximum|maximum prompt length is \d+|reduce the length of the messages/i,
	/maximum context length is \d+ tokens|exceeds (?:the )?maximum allowed input length of [\d,]+ tokens?/i,
	/input \(\d+ tokens\) is longer than the model'?s context length \(\d+ tokens\)|exceeds the limit of \d+|greater than the context length/i,
	/exceeded model token limit|too large for model with \d+ maximum context length|prompt has [\d,]+ tokens?, but the configured context size is [\d,]+ tokens?/i,
	/range of input length should be|model_context_window_exceeded|context[_ ]length[_ ]exceeded|too many tokens|token limit exceeded/i,
];

function hasOverflowWording(value: unknown): boolean {
	return typeof value === "string" && OVERFLOW_WORDING.some(pattern => pattern.test(value));
}

/** Read only Pi's final assistant error for this low-level run. Do not search arbitrary provider prose for keywords. */
export function classifyModelFailure(messages: readonly unknown[]): ModelFailureCause | undefined {
	const message = messages.findLast(value => isRecord(value) && value.role === "assistant");
	if (!isRecord(message) || message.stopReason !== "error" || typeof message.errorMessage !== "string") return;
	const error = message.errorMessage;
	// Pi 1.12's SDK normalization appends the socket cause to its transport error; an HTTP payload quoting it is not transport evidence.
	const transportDetail = /^(?:Connection error\.|fetch failed): ([^\r\n]+)$/.exec(error)?.[1];
	if (transportDetail && (
		/^(?:connect (?:ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH)|getaddrinfo (?:ENOTFOUND|EAI_AGAIN)|read ECONNRESET) .+$/.test(transportDetail) ||
		/^[^()]+ \((?:ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN|ECONNRESET)\)$/.test(transportDetail)
	)) return "connection";
	// Request startup may fail before the first provider call. This is Pi's model runtime error, not an HTTP body.
	if (typeof message.provider === "string" && message.provider && (
		error === `Provider is not configured: ${message.provider}` ||
		error.startsWith(`API key auth failed for provider ${message.provider}: `)
	)) return "authentication";
	// Pi AI 1.12's openai-codex-responses reports usage limits in two ways:
	// - Default WebSocket transport (mapCodexEvents): "Codex error: <message|code>"
	// - SSE fallback (parseErrorResponse): "You have hit your ChatGPT usage limit[ (<plan> plan)].[ Try again in ~<mins> min.]"
	if (message.api === "openai-codex-responses" && (
		error === "Codex error: The usage limit has been reached" ||
		error === "Codex error: usage_limit_reached" ||
		/^You have hit your ChatGPT usage limit(?: \([^()\r\n]+ plan\))?\.(?: Try again in ~\d+ min\.)?$/.test(error)
	)) {
		return "quota";
	}
	// Chat Completions and Anthropic start with the status; Responses prefixes the provider label.
	const match = /^(401|403|429):? (\{[\s\S]*\})$/.exec(error)
		?? /^[^{}\r\n]+ API error \((401|403|429)\): (\{[\s\S]*\})$/.exec(error);
	if (!match) return;
	try {
		const parsed: unknown = JSON.parse(match[2]);
		if (!isRecord(parsed)) return;
		const body = isRecord(parsed.error) ? parsed.error : parsed;
		const quota = match[1] === "429";
		const statusCode = Number(match[1]);
		// Treat a code that merely echoes the HTTP status (e.g. 429 {"type":"rate_limit_error","code":429}) as absent.
		const hasSpecificCode = (code: unknown) => hasCode(code) && code !== statusCode && code !== match[1];
		const codes = quota ? QUOTA_CODES : AUTH_CODES;
		const matchesCode = (code: unknown) => typeof code === "string" && codes.includes(code);
		// A more specific code can contradict the type, including on a proxy's outer envelope.
		if (body !== parsed && hasSpecificCode(parsed.code) && !matchesCode(parsed.code)) return;
		if (quota && (hasOverflowWording(parsed.message) || hasOverflowWording(body.message))) return;
		const recognized = hasSpecificCode(body.code) ? matchesCode(body.code) : quota
			? body.type === "insufficient_quota" || body.type === "rate_limit_error"
			: body.type === "authentication_error";
		if (recognized) return quota ? "quota" : "authentication";
	} catch { /* missing, truncated or unrecognized evidence is not unreachable */ }
}
