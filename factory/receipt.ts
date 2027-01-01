import { stripVTControlCharacters } from "node:util";
import { stripTerminalControl } from "./status.ts";
import type { InputReceipt } from "./storage.ts";

export function formatReceipt(factoryName: string, receipt: InputReceipt): string {
	const clean = stripTerminalControl;
	const runs = receipt.runs ?? [];
	const outcome = receipt.outcome ?? runs.at(-1)?.outcome;
	const lines = [
		`Receipt for ${clean(factoryName)} — queue #${receipt.queue_position}`,
		`Reference: ${clean(receipt.reference)}`,
		`Input ID: ${clean(receipt.input_id)}`,
		`Bound version: ${clean(receipt.bound_version)}`,
		`State: ${clean(receipt.disposition)}`,
		`Outcome: ${outcome ? clean(outcome) : "not recorded"}`,
	];
	if (receipt.outcome_evidence_error) lines.push(`Outcome evidence unavailable: ${clean(receipt.outcome_evidence_error)}`);
	const brief = stripVTControlCharacters(receipt.brief.toWellFormed())
		.replace(/\r\n?/g, "\n")
		.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Cf}]/gu, "");
	lines.push("", "Brief:", brief, "", `Runs: ${runs.length}`);
	for (const run of runs) {
		lines.push(`  Run ${run.run_number}: ${clean(run.task_id)} — ${clean(run.state)}${run.outcome ? ` (${clean(run.outcome)})` : ""}`);
		if (run.error) lines.push(`    Error: ${clean(run.error)}`);
		if (run.evidence_error) lines.push(`    Evidence unavailable: ${clean(run.evidence_error)}`);
		for (const node of run.nodes ?? []) {
			const commandError = node.command?.signal ? `signal ${node.command.signal}`
				: node.command?.exit_code ? `exit code ${node.command.exit_code}` : undefined;
			const notes = [commandError, node.reason, node.recorded_error && `${node.recorded_error.message} (recorded error, unconfirmed)`,
				node.evidence_error && `Damaged evidence: ${node.evidence_error}`].filter(Boolean);
			lines.push(`    ${clean(node.node_id)}: ${clean(node.state)}${notes.length ? ` — ${clean(notes.join("; "))}` : ""}`);
			const failure = node.failure;
			const printed = new Set([node.recorded_error?.message, node.reason]);
			const headline = failure?.summary ?? node.summary;
			// A last response that had to stand in as the headline keeps its label.
			const headlineLabel = headline && headline === failure?.last_response ? "Last response: " : "";
			for (const [label, text] of [[headlineLabel, headline], ["Detail: ", failure?.detail], ["Provider error: ", failure?.provider_error], ["Last response: ", failure?.last_response], ["Delegate error: ", failure?.error_class]] as const) {
				if (!text || printed.has(text)) continue;
				printed.add(text);
				lines.push(`      ${label}${clean(text)}`);
			}
		}
	}
	return lines.join("\n");
}
