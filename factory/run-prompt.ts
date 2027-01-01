/** The terminal question `pi-factory run` asks for a pending **Direction request**. */
import { createInterface } from "node:readline/promises";
import type { DirectionRequestView } from "../bootstrap/factory-requests.ts";
import { stripTerminalControl } from "./status.ts";

export interface DirectionAnswer {
	choice_id?: string;
	decline?: true;
	guidance?: string;
	/** For an exhausted loop's `retry`: the file holding the new input's brief. */
	briefPath?: string;
}

const MAX_TIMER_MS = 2_147_483_647;

function describe(request: DirectionRequestView): string {
	const clean = (value: string) => stripTerminalControl(value);
	return [
		"",
		`${clean(request.node_id)} needs your direction (request ${request.request_id})`,
		`Question: ${clean(request.question)}`,
		`Reason: ${clean(request.reason)}`,
		...(request.evidence.length ? [`Evidence: ${request.evidence.map(clean).join("; ")}`] : []),
		...(request.recommendation?.rationale ? [`Recommendation: ${clean(request.recommendation.choice_id)} (${clean(request.recommendation.rationale)})`] : []),
		...request.choices.map((choice, index) => {
			const route = choice.route === "approve" ? " (approves)" : choice.route === "reject" ? " (rejects)" : "";
			const recommended = request.recommendation?.choice_id === choice.choice_id ? " (recommended)" : "";
			return `  ${index + 1}. ${clean(choice.choice_id)}: ${clean(choice.label)}${route}${recommended}`;
		}),
		...(request.exhaustion ? [] : ["  d. decline (not approval)"]),
		"",
	].join("\n");
}

/** Returns undefined when the person leaves the request unanswered: an empty answer, Ctrl-C, Ctrl-D or `deadlineAt`. */
export async function askDirection(request: DirectionRequestView, deadlineAt?: number): Promise<DirectionAnswer | undefined> {
	const terminal = createInterface({ input: process.stdin, output: process.stderr });
	const abandoned = new AbortController();
	const abandon = () => abandoned.abort();
	terminal.once("SIGINT", abandon);
	terminal.once("close", abandon);
	const timer = deadlineAt === undefined ? undefined
		: setTimeout(abandon, Math.min(Math.max(0, deadlineAt - Date.now()), MAX_TIMER_MS));
	const ask = async (question: string) => (await terminal.question(question, { signal: abandoned.signal })).trim();
	try {
		process.stderr.write(describe(request));
		const range = `1-${request.choices.length}${request.exhaustion ? "" : " or d"}`;
		for (;;) {
			const picked = await ask(`Choose ${range} (empty leaves it unanswered): `);
			if (!picked) return undefined;
			if (picked === "d" && !request.exhaustion) return { decline: true };
			const choice = request.choices[Number(picked) - 1] ?? request.choices.find(candidate => candidate.choice_id === picked);
			if (!choice) continue;
			if (!request.exhaustion) {
				const guidance = await ask("Guidance (empty for none): ");
				return { choice_id: choice.choice_id, ...(guidance ? { guidance } : {}) };
			}
			if (choice.choice_id !== "retry") return { choice_id: choice.choice_id };
			const briefPath = await ask("Path of the new input's brief file (empty leaves the request unanswered): ");
			return briefPath ? { choice_id: choice.choice_id, briefPath } : undefined;
		}
	} catch (error) {
		if (abandoned.signal.aborted) {
			process.stderr.write("\n");
			return undefined;
		}
		throw error;
	} finally {
		clearTimeout(timer);
		terminal.removeListener("close", abandon);
		terminal.close();
	}
}
