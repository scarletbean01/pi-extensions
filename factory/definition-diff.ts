import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../bootstrap/session-store.ts";
import { stripTerminalControl } from "./status.ts";

const MAX_CHANGES = 20;
const MAX_VALUE_LENGTH = 160;
const MAX_PATH_LENGTH = 180;

function shorten(text: string, limit: number): string {
	return text.length > limit ? `${text.slice(0, limit - 1).toWellFormed()}…` : text;
}

function displayValue(value: unknown, start: number): string {
	const text = typeof value === "string" && start > 0
		? `…${JSON.stringify(value.slice(start))}`
		: JSON.stringify(value) ?? "(absent)";
	return shorten(stripTerminalControl(text), MAX_VALUE_LENGTH);
}

function agentMap(value: unknown): Map<string, unknown> | undefined {
	if (!Array.isArray(value)) return undefined;
	const agents = new Map<string, unknown>();
	for (const entry of value) {
		if (!isRecord(entry) || !isRecord(entry.node) || typeof entry.node.node_id !== "string") return undefined;
		const id = entry.node.node_id.toLowerCase();
		if (agents.has(id)) return undefined;
		agents.set(id, entry);
	}
	return agents;
}

export function describeDefinitionChanges(before: Record<string, unknown>, after: Record<string, unknown>): string {
	const changes: string[] = [];
	let truncated = false;
	const visit = (oldValue: unknown, newValue: unknown, path: string, depth: number): void => {
		if (isDeepStrictEqual(oldValue, newValue)) return;
		if (changes.length >= MAX_CHANGES) {
			truncated = true;
			return;
		}
		if (depth < 16 && isRecord(oldValue) && isRecord(newValue)) {
			for (const key of new Set([...Object.keys(oldValue), ...Object.keys(newValue)])) {
				const part = /^[\w-]+$/.test(key) ? `${path ? "." : ""}${key}` : `[${JSON.stringify(key)}]`;
				const oldChild = Object.hasOwn(oldValue, key) ? oldValue[key] : undefined;
				const newChild = Object.hasOwn(newValue, key) ? newValue[key] : undefined;
				visit(oldChild, newChild, path + part, depth + 1);
				if (truncated) break;
			}
			return;
		}
		if (depth < 16 && Array.isArray(oldValue) && Array.isArray(newValue)) {
			for (let i = 0; i < Math.max(oldValue.length, newValue.length) && !truncated; i++) {
				visit(oldValue[i], newValue[i], `${path}[${i}]`, depth + 1);
			}
			return;
		}
		let prefix = 0;
		if (typeof oldValue === "string" && typeof newValue === "string") {
			while (prefix < Math.min(oldValue.length, newValue.length) && oldValue[prefix] === newValue[prefix]) prefix++;
		}
		const start = prefix > 40 ? prefix - 24 : 0;
		const label = shorten(stripTerminalControl(path), MAX_PATH_LENGTH);
		changes.push(`- ${label}: ${displayValue(oldValue, start)}\n+ ${label}: ${displayValue(newValue, start)}`);
	};

	const oldAgents = agentMap(before.agents);
	const newAgents = agentMap(after.agents);
	if (oldAgents && newAgents) {
		const { agents: _before, ...oldFields } = before;
		const { agents: _after, ...newFields } = after;
		visit(oldFields, newFields, "", 0);
		for (const id of new Set([...oldAgents.keys(), ...newAgents.keys()])) {
			if (truncated) break;
			visit(oldAgents.get(id), newAgents.get(id), `agents[${JSON.stringify(id)}]`, 1);
		}
		// Reordering is also a definition change, even when individual nodes match.
		if (changes.length === 0) visit([...oldAgents.keys()], [...newAgents.keys()], "agents order", 16);
	} else {
		visit(before, after, "", 0);
	}
	return [...changes, ...(truncated ? ["… further changes omitted"] : [])].join("\n");
}
