import {
	formatStatusDetail,
	formatStatusList,
	readFactoryStatusDetail,
	readFactoryStatusList,
	resolveFactoryStatePath,
} from "./status.ts";
import { createViewerReader } from "./viewer/server.ts";

function usage(): string {
	return "Usage: pi-factory status [<factory>] [--json] [--all]";
}

function main(argv: string[]): number {
	const [subcommand, ...rest] = argv;
	if (!subcommand || subcommand === "--help" || subcommand === "-h") {
		process.stdout.write(`${usage()}\n`);
		return subcommand ? 0 : 2;
	}
	if (subcommand !== "status") {
		process.stderr.write(`Unknown subcommand: ${subcommand}\n${usage()}\n`);
		return 2;
	}

	let asJson = false;
	let showAll = false;
	let target: string | undefined;
	let positionalOnly = false;
	for (const arg of rest) {
		if (!positionalOnly && arg === "--") {
			positionalOnly = true;
			continue;
		}
		if (!positionalOnly && arg === "--json") {
			asJson = true;
		} else if (!positionalOnly && arg === "--all") {
			showAll = true;
		} else if (!positionalOnly && (arg === "--help" || arg === "-h")) {
			process.stdout.write(`${usage()}\n`);
			return 0;
		} else if (!positionalOnly && arg.startsWith("-")) {
			process.stderr.write(`Unexpected flag: ${arg}\n${usage()}\n`);
			return 2;
		} else if (target === undefined) {
			target = arg;
		} else {
			process.stderr.write(`Unexpected argument: ${arg}\n${usage()}\n`);
			return 2;
		}
	}

	const statePath = resolveFactoryStatePath(process.env);
	const reader = createViewerReader({ statePath, env: process.env });
	if (target !== undefined) {
		if (showAll) {
			process.stderr.write(`--all cannot be combined with a factory target\n${usage()}\n`);
			return 2;
		}
		const detail = readFactoryStatusDetail(reader, target);
		if (asJson) {
			process.stdout.write(`${JSON.stringify(detail, null, 2)}\n`);
		} else {
			const width = process.stdout.isTTY && Number.isFinite(process.stdout.columns) && process.stdout.columns >= 40
				? process.stdout.columns
				: 100;
			process.stdout.write(`${formatStatusDetail(detail, width)}\n`);
		}
		return 0;
	}
	const result = readFactoryStatusList(reader);
	if (asJson) {
		process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
	} else {
		process.stdout.write(`${formatStatusList(result, { all: showAll })}\n`);
	}
	return 0;
}

process.stdout.on("error", () => { /* ignore broken pipe */ });
process.stderr.on("error", () => { /* ignore broken pipe */ });

try {
	process.exitCode = main(process.argv.slice(2));
} catch (error) {
	process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
}
