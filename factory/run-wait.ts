/**
 * What `pi-factory run` reads from the stored records while it waits: whether to keep waiting, which
 * **Direction request** to ask about, or why to stop. It reuses what `status` derives and changes nothing.
 */
import { setTimeout as delay } from "node:timers/promises";
import type { DirectionRequestView } from "../bootstrap/factory-requests.ts";
import { isInputFinal } from "../bootstrap/factory-records.ts";
import type { DaemonAdvanceError } from "./daemon.ts";
import { readLaunchFailureCause } from "./inspection.ts";
import type { Inspection } from "./operations.ts";
import { deriveRunOutcome } from "./queue.ts";
import { readFactoryStatusDetail, type StatusDetailResult, type ViewerReader } from "./status.ts";
import { sanitizeOperatorText } from "./viewer/sanitize.ts";

const WAIT_POLL_MS = 500;
const MAX_CONSECUTIVE_READ_FAILURES = 40;
/**
 * How long a condition must last before `run` stops for it, so that what the watcher or a node is about to
 * change does not end the wait. The watcher passes every 3 s.
 */
const LAUNCH_BLOCKED_MS = 7_000;
const NEEDS_YOU_MS = 10_000;
const STILL_HELD_MS = 15_000;
const NON_RELEASE_PROOF_MS = 20_000;
/** Head blockers that do not clear by waiting. A held factory or checkout does. */
const LASTING_HEAD_BLOCKERS: ReadonlySet<string> = new Set(["preflight", "compatibility", "ceiling", "uncertain", "stopped", "unmanaged"]);

export type RunState = "finished" | "needs_you" | "launch_failed" | "not_started" | "held" | "uncertain" | "timed_out" | "interrupted";

export interface RunStop {
	state: RunState;
	reason?: string;
	requestIds?: string[];
	nextSteps?: string[];
}

export interface WaitContext {
	reader: ViewerReader;
	factoryId: string;
	inputId: string;
	/** `Date.now()` value at which to give up, and the `--timeout` that set it. */
	deadline?: { at: number; seconds: number };
	advanceErrors: () => Promise<DaemonAdvanceError[]>;
	assertAlive: () => void;
	/** What the operator's signals ask for: cancel the run and keep waiting, or leave at once. */
	signals: { readonly cancel: boolean; readonly leave: boolean };
	requestCancel: (restartPending: boolean) => void;
	/** Ask the person at the terminal and send the answer; false leaves the request unanswered. Absent without a terminal. */
	answer?: (request: DirectionRequestView) => Promise<boolean>;
}

type Attempt = Inspection["attempts"][number];
type QueueEntry = Inspection["queue"][number];

interface Observation {
	view: Inspection;
	detail: StatusDetailResult;
	input: QueueEntry;
	/** The input's latest launch, if any. */
	attempt: Attempt | undefined;
	/** Requests of this input that a person can answer and that the run waits for. */
	requests: DirectionRequestView[];
}

export function inputOutcome(view: Inspection, input: QueueEntry): string {
	const released = view.attempts.filter(attempt => attempt.input_id === input.input_id && attempt.release_authorized);
	return input.disposition === "settled" ? deriveRunOutcome(released.at(-1)) ?? "uncertain" : input.disposition;
}

/** Whether the factory or its checkout is still held for this input. */
export function holdsCapacity(view: Inspection, inputId: string): boolean {
	return view.capacity.blocking_hold?.input_id === inputId;
}

function observe(context: WaitContext): Observation | undefined {
	const { reader, factoryId, inputId } = context;
	const view = reader.op({ action: "inspect", factory_id: factoryId });
	const input = view.queue.find(entry => entry.input_id === inputId);
	if (!input) return undefined;
	return {
		view,
		detail: readFactoryStatusDetail(reader, factoryId),
		input,
		attempt: view.attempts.filter(attempt => attempt.input_id === inputId && !attempt.historical).at(-1),
		// A loop that fails its run when used up ends by itself, so its request does not hold the run.
		requests: reader.op({ action: "requests", factory_id: factoryId }).filter(request =>
			request.input_id === inputId && request.state === "pending" && request.can_respond && request.exhaustion?.on_exhausted !== "failed"),
	};
}

function handOver(factoryId: string): string {
	return `With a Factory daemon running (\`pi-factory serve\`), hand it the factory: pi-factory add ${factoryId}`;
}

function inspectStep(factoryId: string): string {
	return `Look: pi-factory status ${factoryId}`;
}

function requestsStop(context: WaitContext, requests: readonly DirectionRequestView[]): RunStop {
	const { factoryId } = context;
	const commands = requests.map(request => {
		const choices = request.choices.map(choice => choice.choice_id).join("|");
		const brief = request.exhaustion && request.choices.some(choice => choice.choice_id === "retry") ? " (retry also needs --file <new brief>)" : "";
		return `Then answer: pi-factory respond ${factoryId} ${request.request_id} <${choices}>${brief}`;
	});
	return {
		state: "needs_you",
		reason: requests.map(request => `${request.node_id} asks: ${request.question}`).join("; "),
		requestIds: requests.map(request => request.request_id),
		nextSteps: [
			handOver(factoryId),
			...commands,
			`Or in Pi: /factory resume ${factoryId}, then /factory respond ${factoryId} <request-id>`,
		],
	};
}

/** The run needs a person and has no request to answer. */
function needsYouStop(context: WaitContext, detail: StatusDetailResult): RunStop {
	const items = detail.needs_you_items.filter(item => !item.request_id);
	const where = items.map(item => item.where_to_look).find(Boolean);
	return {
		state: "needs_you",
		reason: items.map(item => item.node_id ? `${item.node_id}: ${item.reason}` : item.reason).join("; ")
			|| "The run ended with outcome needs_attention.",
		nextSteps: [
			inspectStep(context.factoryId),
			...(where ? [`In Pi (after /factory resume ${context.factoryId}): ${where}`] : []),
		],
	};
}

function launchFailedStop(context: WaitContext, attempt: Attempt): RunStop {
	const { factoryId, inputId, reader } = context;
	const cause = sanitizeOperatorText(readLaunchFailureCause(attempt) ?? "", 512, reader.blockedPaths) || "launch failed before release";
	const replaces = attempt.retry_eligibility?.replaces_pending_restart;
	const proven = attempt.state === "proven_not_released";
	return {
		state: "launch_failed",
		reason: `Launch failed: ${cause}${replaces ? " (the pending Restart cannot launch: the previous run report is unavailable)" : ""}`,
		nextSteps: [
			handOver(factoryId),
			...(proven
				? [
					`Then retry: pi-factory retry ${factoryId} ${inputId} ${attempt.attempt_id}`,
					`Or drop the input: pi-factory discard ${factoryId} ${inputId}`,
				]
				: [`Then see whether it can be retried: pi-factory status ${factoryId}`]),
		],
	};
}

function notStartedStop(context: WaitContext, input: QueueEntry, cause: string): RunStop {
	const reason = sanitizeOperatorText(cause, 512, context.reader.blockedPaths) || "the launch is blocked";
	return {
		state: "not_started",
		reason: `Launch could not start: ${reason}`,
		nextSteps: [`Fix the cause, then run again with the same brief: pi-factory run ${context.factoryId} --reference ${input.reference}`],
	};
}

function timedOutStop(context: WaitContext, observation: Observation | undefined, seconds: number): RunStop {
	const { factoryId, inputId } = context;
	const after = `Timed out after ${seconds} s.`;
	if (!observation) return { state: "timed_out", reason: after, nextSteps: [inspectStep(factoryId)] };
	const { view, detail, input, attempt } = observation;
	const hold = holdsCapacity(view, inputId) ? view.capacity.blocking_hold : undefined;
	if (!hold) {
		const blocker = view.head_status.input_id === inputId && !view.head_status.eligible ? ` (${view.head_status.reason})` : "";
		return {
			state: "timed_out",
			reason: `${after} Input ${inputId} is still ${input.has_pending_restart ? "waiting for its Restart" : input.disposition}${blocker}.`,
			nextSteps: [`Run again with the same brief: pi-factory run ${factoryId} --reference ${input.reference}`, inspectStep(factoryId)],
		};
	}
	const graph = detail.live?.graph;
	const active = graph?.evidence === "available" && attempt?.release_authorized
		? graph.nodes.filter(node => ["running", "waiting", "needs_attention"].includes(node.status)).map(node => `${node.id} ${node.status}`)
		: [];
	return {
		state: "timed_out",
		reason: `${after} Run ${hold.task_id} (input ${inputId}) still holds capacity${active.length ? `; still running or waiting: ${active.join(", ")}` : ""}.`,
		nextSteps: [inspectStep(factoryId), handOver(factoryId)],
	};
}

/**
 * Poll the stored records until the input is final, which waits through every pending **Restart**, or `run` has to
 * stop. Returns nothing when the operator asked to leave first.
 */
export async function waitForStop(context: WaitContext): Promise<RunStop | undefined> {
	const { factoryId, inputId, deadline, signals } = context;
	const since = new Map<string, number>();
	/** True once `holds` has stayed true for `ms`. */
	const lasted = (key: string, holds: boolean, ms: number): boolean => {
		if (!holds) {
			since.delete(key);
			return false;
		}
		const first = since.get(key) ?? Date.now();
		since.set(key, first);
		return Date.now() - first >= ms;
	};
	let failures = 0;
	let observation: Observation | undefined;
	for (;;) {
		try {
			observation = observe(context);
			failures = 0;
		} catch (error) {
			if (++failures >= MAX_CONSECUTIVE_READ_FAILURES) throw error;
		}
		if (observation) {
			const { view, detail, input, attempt, requests } = observation;
			const final = isInputFinal(input);
			const outcome = final ? inputOutcome(view, input) : undefined;
			// After Ctrl-C the run is being cancelled: nothing is asked, and only a run that is stuck ends the wait.
			const cancelling = signals.cancel;
			if (requests.length && !cancelling && !signals.leave && (!final || outcome === "needs_attention")) {
				if (!context.answer) return requestsStop(context, requests);
				const timeLeft = () => !deadline || Date.now() < deadline.at;
				for (const request of requests) {
					if (await context.answer(request)) continue;
					if (signals.cancel || signals.leave) break;
					return timeLeft() ? requestsStop(context, requests) : timedOutStop(context, observation, deadline!.seconds);
				}
				since.clear();
				observation = undefined;
				continue;
			}
			if (outcome === "needs_attention") return needsYouStop(context, detail);
			if (outcome === "uncertain") return { state: "uncertain", reason: detail.uncertainty.join("; ") || "The run outcome is uncertain.", nextSteps: [inspectStep(factoryId)] };
			if (final) return { state: "finished" };
			if (signals.leave) return undefined;

			const restartPending = Boolean(input.has_pending_restart);
			const unreleased = attempt && !attempt.release_authorized && (attempt.state === "failed_before_release" || attempt.state === "proven_not_released")
				? attempt : undefined;
			const released = Boolean(attempt?.release_authorized) && !restartPending;
			if (cancelling) context.requestCancel(restartPending);
			// A Restart is decided with the proof of non-release; until then one may still be queued.
			const proven = unreleased?.state === "proven_not_released";
			const willRestart = proven && restartPending && !unreleased?.retry_eligibility?.replaces_pending_restart;
			const unprovenTooLong = lasted("unproven", Boolean(unreleased) && !proven, NON_RELEASE_PROOF_MS);
			if (unreleased && !cancelling && ((proven && !willRestart) || unprovenTooLong)) return launchFailedStop(context, unreleased);
			const launchError = released || cancelling ? undefined
				: (await context.advanceErrors()).find(entry => entry.factory_id === factoryId && entry.phase === "launch");
			if (lasted("launch-error", Boolean(launchError), LAUNCH_BLOCKED_MS)) return notStartedStop(context, input, launchError!.reason);
			const head = view.head_status;
			const blocked = !cancelling && !released && !unreleased && head.input_id === inputId && !head.eligible && LASTING_HEAD_BLOCKERS.has(head.blocking_kind ?? "");
			if (lasted("blocked", blocked, LAUNCH_BLOCKED_MS)) return notStartedStop(context, input, head.reason ?? "");
			const needsYou = !cancelling && released && detail.needs_you_items.some(item => !item.request_id);
			if (lasted("needs-you", needsYou, NEEDS_YOU_MS)) return needsYouStop(context, detail);
			if (lasted("uncertain", detail.uncertain, STILL_HELD_MS)) {
				return { state: "uncertain", reason: detail.uncertainty.join("; ") || "The run's evidence is uncertain.", nextSteps: [inspectStep(factoryId), handOver(factoryId)] };
			}
			// With a Restart pending too: settling its predecessor frees the capacity, so a lasting hold is stuck.
			const endedButHeld = Boolean(attempt?.release_authorized) && holdsCapacity(view, inputId) && detail.state === "ended";
			if (lasted("ended-held", endedButHeld, STILL_HELD_MS)) {
				const why = attempt?.settlement?.execution_settlement.reason;
				return { state: "held", reason: `The run ended but its capacity is still held${why ? `: ${why}` : "."}`, nextSteps: [inspectStep(factoryId), handOver(factoryId)] };
			}
		}
		if (signals.leave) return undefined;
		if (deadline && Date.now() >= deadline.at) return timedOutStop(context, observation, deadline.seconds);
		context.assertAlive();
		await delay(WAIT_POLL_MS);
	}
}
