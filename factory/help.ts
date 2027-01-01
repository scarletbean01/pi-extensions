/** Single source for `pi-factory` help: the overview, `help <command>` and the man page (`help --man`). */
import { SERVICE_ENABLE_COMMAND, SERVICE_INSTALL_COMMAND } from "./service.ts";

type Entry = readonly [term: string, text: string];

interface CommandHelp {
	name: string;
	/** Full usage lines without the `pi-factory` prefix. */
	usage: string;
	summary: string;
	details: readonly string[];
	options?: readonly Entry[];
	exitCodes?: readonly Entry[];
	examples?: readonly Entry[];
	seeAlso?: readonly string[];
}

const YES: Entry = ["-y, --yes", "Confirm without asking. Required when stdin or stderr is not a terminal."];
const FILE: Entry = ["-f, --file <path|->", "Read the brief from this UTF-8 file; - reads standard input. Without --file, standard input is read."];
const NEEDS_DAEMON = "Needs a running daemon that manages the factory.";

const GROUPS: readonly { title: string; commands: readonly CommandHelp[] }[] = [
	{
		title: "Run work",
		commands: [
			{
				name: "submit",
				usage: "submit <factory> [reference] [--file <path>] [--reference <ref>] [--json]",
				summary: "Queue a brief and return at once with a receipt",
				details: [
					`Accepts one brief as the factory's next input. The daemon launches it when it reaches the head of the queue. ${NEEDS_DAEMON}`,
					"The receipt gives the input ID, the bound definition version and the queue number. Reusing a reference with the identical brief returns the original receipt instead of a duplicate; a different brief under the same reference is an error.",
				],
				options: [
					FILE,
					["--reference <ref>, --ref <ref>", "Your name for this input. Give it here or as the second argument, not both. Default: sub-<uuid>."],
					["--json", "Print the receipt as JSON."],
				],
				examples: [["pi-factory submit check-project --file brief.txt --reference check-001", "Queue a brief under a stable reference."]],
				seeAlso: ["run", "status", "discard"],
			},
			{
				name: "run",
				usage: "run <factory|factory-file> [--file <path|->] [--reference <ref>] [--yes] [--force] [--takeover] [--timeout <seconds>] [--json]",
				summary: "Run one brief without the daemon and wait for its outcome",
				details: [
					"Runs one brief, waits for the input to become final (through automatic restarts) and exits with the outcome. If the daemon already manages the factory, `run` submits through the daemon and leaves management unchanged. Otherwise it starts a private manager for this one factory and releases it afterwards; it needs pi, a reachable Host backend and a trusted working directory, but not `pi-factory serve`.",
					"Pass a Factory file (use `./` or an absolute path to disambiguate) to publish it into the persistent store as `apply` does before running the brief. A new or changed definition asks for confirmation (or needs --yes without a terminal) and is not enrolled in the daemon. An unchanged file publishes nothing and asks nothing.",
					"Refuses to admit the brief when the factory is stopped, managed by a live Pi session or another process, has other queued inputs (on the private path), or its capacity or checkout is held. A Factory file definition already approved and published stays published.",
					"Progress goes to stderr and one result to stdout. In a terminal, `run` asks you to answer a pending Direction request; pass the brief with --file so that stdin stays free for that.",
					"Ctrl-C cancels the input and waits for it to settle. A second Ctrl-C leaves at once: nodes already started keep running. Run the same brief with the same --reference to wait for that input again.",
				],
				options: [
					FILE,
					["--reference <ref>", "Your name for this input. The same reference and identical brief reach the same input again instead of repeating the work. Default: run-<uuid>."],
					["-y, --yes", "Approve publishing a new or changed Factory file without asking. Required when stdin or stderr is not a terminal. Only for Factory file targets."],
					["--force", "Allow a Factory file to replace a version made interactively in Pi. Still asks for confirmation. Only for Factory file targets."],
					["--takeover", "Take over a factory left managed by a process that is gone. Never replaces a live manager."],
					["--timeout <seconds>", "Stop waiting after this long, with exit code 7. Work already started keeps running."],
					["--json", "Print the result as JSON, including state, outcome and next_steps."],
				],
				exitCodes: [
					["0", "The input is final and its run succeeded."],
					["1", "Refused, or failed before the input was accepted, or the launch could not start and holds nothing."],
					["2", "Usage error, or a Factory file change needed --yes without a terminal."],
					["5", "The input is final but its run did not succeed."],
					["6", "The run needs you: answer its request, or look where the result points."],
					["7", "A launch failed, work is still held or uncertain, --timeout passed, or run was interrupted."],
				],
				examples: [
					["pi-factory run check-project --file brief.txt --reference ci-42 --timeout 3600 --json", "Run one brief in CI, bounded to an hour."],
					["pi-factory run ./factory.json --file brief.txt --reference ci-43 --yes --json", "Publish a Factory file without the daemon and run one brief."],
				],
				seeAlso: ["submit", "apply", "respond", "add"],
			},
			{
				name: "respond",
				usage: "respond [<factory> [<request-id> [<choice-id>]]] [--decline] [--guidance <text>] [--file <path|->] [--yes]",
				summary: "Answer a run's pending Direction request",
				details: [
					`A run that needs a human decision raises a Direction request and waits. Without a factory, request ID, or choice ID in a terminal, \`respond\` opens a chooser for pending requests and their choices, then prompts for optional guidance (or a replacement brief file for an exhaustion retry). \`pi-factory status <factory>\` shows request IDs, questions, evidence and choices. Asks for confirmation. ${NEEDS_DAEMON}`,
					"When a revision loop is used up, choosing retry needs a replacement brief (--file); such a request accepts neither --decline nor --guidance.",
				],
				options: [
					["--decline", "Decline instead of choosing, where the request allows it."],
					["--guidance <text>", "Extra direction for an ordinary request."],
					["-f, --file <path|->", "Replacement brief for an exhaustion retry. --file - requires --yes."],
					YES,
				],
				examples: [["pi-factory respond check-project <request-id> <choice-id> --guidance \"Keep the public API\"", "Answer with a choice and guidance."]],
				seeAlso: ["status"],
			},
		],
	},
	{
		title: "Watch work",
		commands: [
			{
				name: "status",
				usage: "status [<factory>] [--json] [--all] [--verbose]",
				summary: "Print a snapshot of all factories, or one in detail",
				details: [
					"Read-only, and works with the daemon down. With a factory, shows what needs you first: pending requests and the one command that would move a stuck run forward, then the run graph, the queue and past failures.",
					"For a held run that cannot finish on its own, Action needed (in both list and detail views) shows one next step in this order: answer a pending Direction request (`respond`), retry a launch that never started (`retry`), cancel a stuck released run not yet cancelled (`cancel`), clear an eligible hold (bare `pi-factory clear <factory-id>` with a reminder to check nothing is still running), or state what is awaited. A known cancel request is shown first with its time and is never suggested twice. A healthy running run suggests nothing.",
					"When the daemon is down, starting, or an older version that does not report held runs, `status` says the next step cannot be judged and how to start or restart the daemon (restart a running daemon after upgrading so it reports held runs).",
					"Exit code 0 means the snapshot was printed, not that the work is healthy: read the output or use --json (which only adds fields such as `daemon.held_runs` and `next_action`).",
				],
				options: [
					["--json", "Print JSON, the form for scripts: the text layout can change."],
					["--all", "Also list deleted factories. Not valid with a factory."],
					["--verbose", "Show every node, the queue table, full IDs and the model ladder."],
				],
				examples: [["pi-factory status check-project --json", "Inspect one factory from a script."]],
				seeAlso: ["monitor", "receipt", "viewer"],
			},
			{
				name: "receipt",
				usage: "receipt [<factory> [<input>]] [--json]",
				summary: "Show the brief, state, outcome and runs of one input",
				details: [
					"Read-only; works with the daemon down. Includes finished and discarded inputs, with node results and recorded errors when available.",
					"In a terminal, omit <input> to choose from all inputs, newest first. Type to filter by brief or outcome. Omit <factory> too to choose among factories with receipts.",
					"<input> is a queue number (1–7 digits), full submission reference, full input ID, or unique prefix of either. Exact IDs and references win; ambiguous prefixes list their matches.",
					"--json and non-interactive use require both <factory> and <input>.",
				],
				options: [["--json", "Print the stored receipt and run evidence as JSON."]],
				examples: [["pi-factory receipt check-project 2", "Read the receipt for queue number 2."]],
				seeAlso: ["status", "submit", "discard"],
			},
			{
				name: "monitor",
				usage: "monitor [<factory>] [--interval <seconds>] [--all]",
				summary: "Show status live in the terminal",
				details: ["Read-only. Shares the status Action needed layout and keeps a bare `clear` command together with its safety reminder when truncated. Needs a terminal; use `status --json` in scripts. Press Ctrl-C to leave; work is unaffected."],
				options: [
					["--interval <seconds>", "Refresh period, up to 86400. Default: 3."],
					["--all", "Also list deleted factories. Not valid with a factory."],
				],
				seeAlso: ["status"],
			},
			{
				name: "viewer",
				usage: "viewer [status | stop]",
				summary: "Start, check or stop the read-only web dashboard",
				details: [
					"Without an argument, starts the Factory Web Viewer in the background on loopback, or reuses the running one, and prints its URL. `viewer status` reports whether it is running; `viewer stop` stops it. It needs no daemon.",
				],
				seeAlso: ["status", "monitor"],
			},
		],
	},
	{
		title: "Set up factories",
		commands: [
			{
				name: "apply",
				usage: "apply <file> [--force] [--yes]",
				summary: "Create or update a factory from a JSON Factory file",
				details: [
					"The file is { \"name\": ..., \"draft\": ... }: the graph, personas and limits go under draft, with draft.project_cwd relative to the file. Needs a running daemon and a checkout that Pi trusts.",
					"A new factory is published as v1 and managed by the daemon. A changed definition becomes the next version; queued and running inputs keep the version they were bound to. An unchanged file does nothing and does not prompt. Prints JSON with action, factory and version.",
				],
				options: [
					["--force", "Publish even though the current version was made interactively in Pi. Still asks for confirmation."],
					YES,
				],
				examples: [["pi-factory apply .pi/factory.json", "Publish the definition kept in this checkout."]],
				seeAlso: ["add", "submit"],
			},
			{
				name: "add",
				usage: "add [<factory>] [--yes]",
				summary: "Put an existing factory under the daemon's management",
				details: ["The daemon keeps managing it across restarts. A stopped factory stays stopped; use `resume` afterwards. Without <factory> in a terminal, opens a chooser listing unmanaged factories. Refuses if a live Pi session or other manager has it. Factories created by `apply` are already added. Needs a running daemon."],
				options: [YES],
				seeAlso: ["remove", "resume"],
			},
			{
				name: "remove",
				usage: "remove [<factory>] [--yes]",
				summary: "Release a factory from the daemon without deleting it",
				details: [`Does not touch the queue, running work, holds or stop state. Without <factory> in a terminal, opens a chooser listing managed factories. Use it to hand a factory back to Pi. ${NEEDS_DAEMON}`],
				options: [YES],
				seeAlso: ["add"],
			},
		],
	},
	{
		title: "Control and recover",
		commands: [
			{
				name: "stop",
				usage: "stop [<factory>] [--yes]",
				summary: "Stop accepting and launching work; running work continues",
				details: [`Queued inputs, holds and pending requests stay as they are. Without <factory> in a terminal, opens a chooser listing managed factories that are not stopped. To end the running input as well, use \`cancel\`. ${NEEDS_DAEMON}`],
				options: [YES],
				seeAlso: ["resume", "cancel"],
			},
			{
				name: "resume",
				usage: "resume [<factory>]",
				summary: "Undo stop, so that queued work can launch",
				details: [`Does not ask for confirmation. Without <factory> in a terminal, always shows a chooser of stopped managed factories (even with one candidate). It does not claim management: use \`add\` first if the daemon does not manage the factory. ${NEEDS_DAEMON}`],
				seeAlso: ["stop", "add"],
			},
			{
				name: "cancel",
				usage: "cancel [<factory>] [--yes]",
				summary: "Request cancellation of the running input",
				details: [`Not instant: capacity stays held until the run settles, so check \`status\`. Without <factory> in a terminal, opens a chooser listing managed factories with a running input. A cancelled run is not restarted. ${NEEDS_DAEMON}`],
				options: [YES],
				seeAlso: ["discard", "clear", "status"],
			},
			{
				name: "discard",
				usage: "discard [<factory> [<input>]] [--yes]",
				summary: "Remove a queued input, failed launch or pending restart",
				details: [
					`Without <input>, discard shows an interactive list and needs a terminal. <input> may be the queue number (1-7 digits), full submission reference, full input ID, or a unique prefix of either. With --yes, only a full input ID or full submission reference is accepted. ${NEEDS_DAEMON}`,
					"Choosing the running input cancels its run instead; the confirmation says so.",
				],
				options: [YES],
				examples: [
					["pi-factory discard", "Pick what to discard from a list."],
					["pi-factory discard check-project 2", "Discard queue number 2 after confirmation."],
					["pi-factory discard check-project <input-id> --yes", "Discard one input from a script."],
				],
				seeAlso: ["cancel", "retry"],
			},
			{
				name: "retry",
				usage: "retry [<factory> [<input> [previous-attempt-id]]] [--yes]",
				summary: "Retry a launch that failed before any work started",
				details: [
					`Only for a launch proven never to have released its nodes. It does not rerun work that ran and failed: submit a new brief for that. Without a factory or input in a terminal, \`retry\` opens a chooser listing only retryable failed launches. <input> accepts the same forms as discard (queue number 1-7 digits, full reference, full input ID, or unique prefix). When [previous-attempt-id] is omitted interactively, the latest retryable attempt is used and named in the confirmation. With --yes, both the exact input and the attempt ID are required. \`status\` prints the exact command when a retry is possible. ${NEEDS_DAEMON}`,
				],
				options: [YES],
				seeAlso: ["discard", "status"],
			},
			{
				name: "clear",
				usage: "clear [<factory>] [--reason <text>] [--evidence <text>] [--acknowledge-unknown-effects] [--yes]",
				summary: "Free capacity held by a run that cannot settle",
				details: [
					`A last resort, recorded as an operator decision. Eligibility is checked first, before any prompt or flag is used. First check that none of the run's agents or commands are still working: clearing does not stop them, and their past effects stay unknown. Try \`cancel\` first. Without <factory> in a terminal, offers only eligible holds (and prints reasons for ineligible ones). In a terminal, prompts only for missing values, with no default text; acknowledgement requires typing the factory name verbatim. Without a terminal, every flag including --acknowledge-unknown-effects is required (--yes alone never clears). ${NEEDS_DAEMON}`,
				],
				options: [
					["--reason <text>", "Why the hold is being cleared. Required without a terminal."],
					["--evidence <text>", "What you checked. Required without a terminal."],
					["--acknowledge-unknown-effects", "Accept that the run's past effects are unknown. Required without a terminal, even with --yes."],
					YES,
				],
				seeAlso: ["cancel", "status"],
			},
		],
	},
	{
		title: "Daemon",
		commands: [
			{
				name: "install",
				usage: "install [--yes]",
				summary: "Install the command link and systemd user service",
				details: [
					"Links ~/.local/bin/pi-factory to this checkout and writes the user unit; keep the checkout in place. It needs pi and hc on PATH. It does not start the service. To start it now and at login:",
					SERVICE_ENABLE_COMMAND,
				],
				options: [YES],
				seeAlso: ["uninstall", "serve"],
			},
			{
				name: "uninstall",
				usage: "uninstall [--yes]",
				summary: "Remove the installed link and service",
				details: ["Stop the service first:", "systemctl --user disable --now pi-factory.service"],
				options: [YES],
				seeAlso: ["install"],
			},
			{
				name: "serve",
				usage: "serve [--service]",
				summary: "Run the daemon in the foreground",
				details: [
					"Runs until Ctrl-C, SIGTERM or SIGHUP. Closing its terminal stops it, and nohup does not prevent that. Start it from a trusted directory.",
					"To keep the daemon running in the background, use the systemd user service:",
					SERVICE_INSTALL_COMMAND,
					SERVICE_ENABLE_COMMAND,
				],
				options: [["--service", "Force the hc Host backend and ignore inherited Herdr and hc caller terminal variables. Used by the systemd user unit."]],
				seeAlso: ["install", "status"],
			},
		],
	},
];

const DESCRIPTION: readonly string[] = [
	"A software factory is a published workflow: a graph of agents and commands that runs against one checkout. You give it plain-text briefs. Each brief becomes an input in a first-in, first-out queue, and each input is carried out by a run of the graph.",
	"The daemon (`pi-factory serve`, normally a systemd user service) launches and settles that work without an open Pi session. Without a daemon, `pi-factory run` carries out a single brief.",
	"<factory> is an exact, case-sensitive factory name or its UUID.",
];

const GETTING_STARTED: readonly Entry[] = [
	[SERVICE_INSTALL_COMMAND, "Install the command and service."],
	[SERVICE_ENABLE_COMMAND, "Start the daemon."],
	["pi-factory apply .pi/factory.json", "Publish a factory from a file."],
	["pi-factory submit check-project --file brief.txt", "Give it work."],
	["pi-factory monitor check-project", "Watch it."],
];

const EXIT_CODES: readonly Entry[] = [
	["0", "Success. For status, only that the snapshot was printed."],
	["1", "The operation failed or was refused, or you declined the confirmation."],
	["2", "Usage error, or a confirmation was needed: no terminal and no --yes, or the facts changed after --yes."],
	["3", "The daemon could not be reached; nothing was sent."],
	["4", "The connection was lost after sending, so the outcome is unclear. Check status before repeating."],
	["5, 6, 7", "From run only: the run did not succeed, needs you, or is unfinished. See `pi-factory help run`."],
];

const ENVIRONMENT: readonly Entry[] = [
	["FACTORY_STATE_PATH", "Factory store file. Overrides the directories below."],
	["PI_FACTORY_STATE_DIR", "Directory of factories.sqlite. Falls back to PI_BOOTSTRAP_STATE_DIR, then ~/.pi/agent/bootstrap-sessions."],
	["PI_FACTORY_COORDINATION_DIR", "Directory of the checkout coordination store."],
	["PI_FACTORY_DAEMON_SOCKET", "Control socket. Default: daemon.sock beside the store."],
	["PI_BOOTSTRAP_HOST", "Host backend that runs the agents, such as hc."],
];

const FILES: readonly Entry[] = [
	["~/.config/pi-factory/daemon.env", "Environment for the systemd service, as NAME=value lines. The service does not read shell startup files. Restart it after a change."],
	["~/.config/systemd/user/pi-factory.service", "The unit written by install. Read its log with: journalctl --user -u pi-factory.service"],
];

const NOTES: readonly string[] = [
	"Commands that change a factory, except `submit`, `run` by name or ID, and `resume`, show what will change and ask first. The daemon and its clients must use the same store and socket settings.",
	"Changing commands are refused inside Bootstrap worker sessions. That is a guard against accidents, not a security boundary.",
];

const COMMANDS = GROUPS.flatMap(group => group.commands);
const SHELL_LINES = new Set([SERVICE_INSTALL_COMMAND, SERVICE_ENABLE_COMMAND, "systemctl --user disable --now pi-factory.service"]);

function wrap(text: string, width: number, indent = ""): string[] {
	const lines: string[] = [];
	let line = "";
	for (const word of text.split(" ")) {
		if (line && indent.length + line.length + 1 + word.length > width) {
			lines.push(indent + line);
			line = word;
		} else line = line ? `${line} ${word}` : word;
	}
	return [...lines, indent + line];
}

function textEntries(entries: readonly Entry[], width: number): string[] {
	return entries.flatMap(([term, text]) => {
		const lines = wrap(text, width, "      ");
		// A short term, such as an exit code, shares the first line of its text.
		return term.length <= 2 ? [`  ${term.padEnd(4)}${lines[0]!.trimStart()}`, ...lines.slice(1)] : [`  ${term}`, ...lines];
	});
}

function textParagraphs(paragraphs: readonly string[], width: number): string[] {
	return paragraphs.flatMap(text => ["", ...(SHELL_LINES.has(text) ? [`  ${text}`] : wrap(text, width))]);
}

/** Short usage list, printed after argument errors. */
export function usageText(): string {
	return ["Usage:", ...COMMANDS.map(command => `  pi-factory ${command.usage}`), "", "Run `pi-factory help <command>` for details."].join("\n");
}

/** `pi-factory --help`: what it is, every command in one line each, and where to go next. */
export function overviewText(width = 80): string {
	const column = Math.max(...COMMANDS.map(command => command.name.length)) + 4;
	return [
		"pi-factory - run software factories from the terminal",
		"",
		"Usage: pi-factory <command> [arguments]",
		...textParagraphs(DESCRIPTION, width),
		...GROUPS.flatMap(group => ["", `${group.title}:`, ...group.commands.map(command => `  ${command.name.padEnd(column)}${command.summary}`)]),
		"", "Getting started:", ...textEntries(GETTING_STARTED, width),
		"", "Exit codes:", ...textEntries(EXIT_CODES, width),
		"", "More help:",
		"  pi-factory help <command>          Options and examples of one command",
		"  pi-factory help --man | man -l -   The full manual",
	].join("\n");
}

/** `pi-factory help <command>` and `pi-factory <command> --help`; undefined for an unknown command. */
export function commandHelpText(name: string, width = 80): string | undefined {
	const command = COMMANDS.find(item => item.name === name);
	if (!command) return undefined;
	const section = (title: string, entries: readonly Entry[] | undefined) => entries ? ["", `${title}:`, ...textEntries(entries, width)] : [];
	return [
		`Usage: pi-factory ${command.usage}`,
		"",
		`${command.summary}.`,
		...textParagraphs(command.details, width),
		...section("Options", command.options),
		...section("Exit codes", command.exitCodes),
		...section("Examples", command.examples),
		...(command.seeAlso ? ["", `See also: ${command.seeAlso.map(item => `pi-factory help ${item}`).join(", ")}`] : []),
	].join("\n");
}

function roff(text: string): string {
	return text.replaceAll("\\", "\\e").replaceAll("-", "\\-").replace(/^([.'])/gm, "\\&$1").replace(/`([^`]+)`/g, "\\fB$1\\fR");
}

function roffEntries(entries: readonly Entry[]): string[] {
	return entries.flatMap(([term, text]) => [".TP", `\\fB${roff(term)}\\fR`, roff(text)]);
}

function roffParagraphs(paragraphs: readonly string[]): string[] {
	return paragraphs.flatMap(text => SHELL_LINES.has(text) ? [".PP", ".RS 4", `\\fB${roff(text)}\\fR`, ".RE"] : [".PP", roff(text)]);
}

/** `pi-factory help --man`: the whole manual as a man(7) page. */
export function manPage(): string {
	return [
		'.TH PI\\-FACTORY 1 "" "pi\\-factory" "User Commands"',
		".nh", ".ad l",
		".SH NAME", "pi\\-factory \\- run software factories from the terminal",
		".SH SYNOPSIS", "\\fBpi\\-factory\\fR \\fIcommand\\fR [\\fIarguments\\fR]",
		".SH DESCRIPTION", ...roffParagraphs(DESCRIPTION), ...roffParagraphs(NOTES),
		".SH GETTING STARTED", ...roffEntries(GETTING_STARTED),
		".SH COMMANDS",
		...GROUPS.flatMap(group => [
			`.SS ${roff(group.title)}`,
			...group.commands.flatMap(command => [
				".TP", `\\fBpi\\-factory ${roff(command.usage)}\\fR`, `${roff(command.summary)}.`, ".RS",
				...roffParagraphs(command.details),
				...(command.options ? roffEntries(command.options) : []),
				...(command.exitCodes ? [".PP", "Exit codes:", ...roffEntries(command.exitCodes)] : []),
				...(command.examples ? [".PP", "Examples:", ...roffEntries(command.examples)] : []),
				".RE",
			]),
		]),
		".SH EXIT STATUS", ...roffEntries(EXIT_CODES),
		".SH ENVIRONMENT", ...roffEntries(ENVIRONMENT),
		".SH FILES", ...roffEntries(FILES),
		".SH SEE ALSO", roff("docs/factory-guide.md in the pi-factory checkout"),
	].join("\n");
}
