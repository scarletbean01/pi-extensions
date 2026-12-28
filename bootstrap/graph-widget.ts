import type { ExtensionContext } from "@mariozechner/pi-coding-agent";
import type { BootstrapService, RunStatus } from "./lifecycle.ts";
import { attemptKey, attemptNumber } from "./review-plan.ts";
import { formatAutomaticCleanup } from "./reporting.ts";
import { clipGraphText, renderGraph, type GraphViewModel } from "./graph-view.ts";
import { dispositionPath, expectationFor, inboundEdgesOf, parseCompletion, parseDisposition, readJson, resultPath } from "./session-store.ts";

const MAX_READ_FAILURES = 3;

function deriveWidgetMaxHeight(tui: unknown, noticeLines: number): number | undefined {
	const t = tui as { terminal?: { rows?: unknown }; rows?: unknown } | undefined;
	const rawRows = typeof t?.terminal?.rows === "number" ? t.terminal.rows : typeof t?.rows === "number" ? t.rows : undefined;
	if (rawRows === undefined || !Number.isFinite(rawRows) || rawRows <= 0) return undefined;
	const rows = Math.floor(rawRows);
	const reserved = Math.max(4, Math.ceil(rows * 0.25));
	return Math.max(1, rows - reserved - noticeLines);
}

function settled(status: RunStatus): boolean {
	const { manifest, outcome } = status;
	if (manifest.status === "error" || manifest.status === "cleaned" || manifest.session_dir_removed) return true;
	return outcome.terminal && !(manifest.status === "applied" && manifest.cleanup_policy?.mode === "on_success" && outcome.state === "succeeded" &&
		!status.worker_errors.length && !status.delivery_errors.length);
}

function shouldKeepWatchOnNewRun(status: RunStatus): boolean {
	if (status.manifest.status === "cleaned" || status.manifest.session_dir_removed) return false;
	if (status.manifest.status === "error") return status.manifest.phase === "uncertain";
	if (status.outcome.state === "needs_attention" || status.agents.some(agent => agent.execution === "needs_attention")) return true;
	if (!status.outcome.terminal) return true;
	if (status.agents.some(agent => agent.cancelling || (agent.parked && !agent.finalized))) return true;
	if (status.outcome.state === "succeeded" && status.delivery_errors.length > 0 && status.manifest.cleanup_policy?.mode === "on_success") {
		return true;
	}
	return false;
}

function recordedTime({ manifest, agents }: RunStatus): number {
	let latest = -Infinity;
	for (const [i, entry] of manifest.pane_manifest.entries()) {
		const agent = agents[i];
		const expected = { ...expectationFor(manifest, entry), attempt_id: agent.attempt_id };
		const key = attemptKey(manifest.review_plan, entry.instance_id, attemptNumber(agent.attempt_id));
		try {
			const time = agent.result_status
				? parseCompletion(readJson(resultPath(manifest.session_dir, key)), expected).completed_at
				: parseDisposition(readJson(dispositionPath(manifest.session_dir, key)), expected).recorded_at;
			const recorded = Date.parse(time);
			if (Number.isFinite(recorded)) latest = Math.max(latest, recorded);
		} catch {
			// Older records and nodes with no result or disposition can use the manifest timestamp.
		}
	}
	return Number.isFinite(latest) ? latest : Date.parse(manifest.updated_at);
}

function liveGraph({ manifest, agents, outcome, pending, worker_errors, delivery_errors, escalation }: RunStatus, observedAt: number): GraphViewModel {
	const byInstance = new Map(agents.map(agent => [agent.instance_id, agent]));
	const decisionInstances = new Set(manifest.review_plan?.loops.map(loop => loop.reviewer));
	const cleaned = manifest.status === "cleaned";
	const fallbackSummary = escalation
		? (() => {
			const ladderText = escalation.fallback_model_ladder?.length
				? escalation.fallback_model_ladder.map(r => `${r.model}${r.thinking ? `:${r.thinking}` : ""} x${r.tries}`).join(", ")
				: escalation.fallback_model;
			const activeText = escalation.fallback_current_model && escalation.fallback_ladder_total_rungs
				? ` [${escalation.fallback_current_model} ${escalation.fallback_ladder_try ?? 1}/${escalation.fallback_ladder_rung_tries ?? 1} · rung ${escalation.fallback_ladder_rung ?? 1}/${escalation.fallback_ladder_total_rungs}]`
				: "";
			return `fallback ${escalation.fallback_persona}${ladderText ? ` (${ladderText})` : ""}${activeText}`;
		})()
		: undefined;
	return {
		mode: "live",
		runId: manifest.task_id,
		topology: manifest.topology,
		outcome: outcome.state,
		cleaned,
		elapsedMs: observedAt - Date.parse(manifest.created_at),
		pendingCount: pending.length,
		errorCount: worker_errors.length + delivery_errors.length + outcome.counts.failed,
		...(fallbackSummary ? { fallbackSummary } : {}),
		nodes: manifest.pane_manifest.map(entry => {
			const agent = byInstance.get(entry.instance_id)!;
			const parents = inboundEdgesOf(entry).map(id => byInstance.get(id)).filter(parent => parent !== undefined);
			const isDecision = decisionInstances.has(entry.instance_id);
			return {
				id: agent.node_id,
				inboundEdges: parents.map(parent => parent.node_id),
				state: agent.parked ? "parked" : agent.execution,
				...(agent.pending_steering ? { pendingSteering: agent.pending_steering } : {}),
				...(agent.consumed_steering ? { consumedSteering: agent.consumed_steering } : {}),
				elapsedMs: agent.elapsed_ms,
				edgeStates: agent.edge_states,
				...(agent.attempt_limit && agent.attempt_limit > 1 ? { loop: {
					attempt: attemptNumber(agent.attempt_id),
					maxAttempts: agent.attempt_limit,
					...(isDecision && agent.last_verdict ? { lastVerdict: agent.last_verdict } : {}),
				} } : {}),
				...(agent.current_model && agent.ladder_total_rungs ? { ladder: {
					model: agent.current_model,
					try: agent.ladder_try ?? 1,
					rungTries: agent.ladder_rung_tries ?? 1,
					rung: agent.ladder_rung ?? 1,
					totalRungs: agent.ladder_total_rungs,
					...(agent.waiting_for_next_agent ? { waitingForNextAgent: true } : {}),
				} } : {}),
			};
		}),
	};
}

interface WidgetFrame {
	graph?: GraphViewModel;
	notice?: string;
}

function updateFrame(frame: WidgetFrame, status: RunStatus, useRecordedTime: boolean): void {
	if (status.manifest.session_dir_removed) {
		frame.notice = status.manifest.status === "cleaned" ? "Run cleaned · Session files unavailable" : "Session files unavailable";
		return;
	}
	frame.graph = liveGraph(status, useRecordedTime ? recordedTime(status) : Date.now());
	frame.notice = status.manifest.cleanup_trigger === "auto"
		? formatAutomaticCleanup(status.manifest)
		: (status.manifest.factory_managed && status.manifest.status === "error" ? status.manifest.error : undefined);
}

export function createGraphWidgets(
	readStatus: BootstrapService["statusWithCleanup"],
	onAutomaticCleanup?: (taskId: string, message: string) => void,
	pureReadStatus?: BootstrapService["status"],
) {
	let session = 0;
	const watches = new Map<string, { taskId: string; cwd: string; removeWidget(): void; stop(): void; frame: WidgetFrame; hasWidget(): boolean }>();

	function pruneFinishedWatches(excludeKey: string): Promise<void> | undefined {
		if (!pureReadStatus) return undefined;
		const others = [...watches.entries()].filter(([k]) => k !== excludeKey);
		if (others.length === 0) return undefined;
		const promises: Promise<void>[] = [];
		for (const [, watch] of others) {
			const handleDecision = (keep: boolean) => {
				if (!keep) watch.removeWidget();
			};
			try {
				const res = pureReadStatus(watch.taskId, watch.cwd);
				if (res instanceof Promise) {
					promises.push(res.then(
						fresh => handleDecision(shouldKeepWatchOnNewRun(fresh)),
						// Keep the widget when status cannot be read so an active run is never removed on a read error.
						() => handleDecision(true),
					));
				} else {
					handleDecision(shouldKeepWatchOnNewRun(res));
				}
			} catch {
				// Keep the widget when status cannot be read so an active run is never removed on a read error.
				handleDecision(true);
			}
		}
		return promises.length > 0 ? Promise.all(promises).then(() => undefined) : undefined;
	}

	function attach(taskId: string, ctx: ExtensionContext, status: RunStatus): void {
		const key = `bootstrap-${taskId}`;
		const previous = watches.get(key);
		const frame: WidgetFrame = { graph: previous?.frame.graph };
		updateFrame(frame, status, true);
		previous?.stop();
		previous?.removeWidget();

		let timer: ReturnType<typeof setInterval> | undefined;
		let stopped = false;
		let refreshing = false;
		let failures = 0;
		let redraw: (() => void) | undefined;
		let widgetRegistered = false;
		const auto = status.manifest.cleanup_policy?.mode === "on_success";
		const stop = () => { stopped = true; clearInterval(timer); };
		const removeWidget = () => {
			if (!widgetRegistered) return;
			widgetRegistered = false;
			redraw = undefined;
			try { ctx.ui.setWidget(key, undefined); } catch { /* The UI may already be gone. */ }
		};
		const announce = (current: RunStatus) => {
			const message = formatAutomaticCleanup(current.manifest);
			if (!message) return;
			try { onAutomaticCleanup?.(taskId, message); } catch { /* Status still exposes the completed cleanup. */ }
		};
		const update = (current: RunStatus) => {
			if (stopped) return;
			const done = settled(current);
			updateFrame(frame, current, current.outcome.terminal || done);
			failures = 0;
			if (done) {
				stop();
				if (!widgetRegistered) watches.delete(key);
			}
			redraw?.();
		};
		const readFailed = (error: unknown) => {
			if (stopped) return;
			const ioError = error as NodeJS.ErrnoException;
			if (ioError?.code === "ENOENT" && ioError.path === status.manifest.session_dir) {
				frame.notice = "Session files unavailable";
			} else {
				if (++failures < MAX_READ_FAILURES) return;
				frame.notice = "Stale · Status read failed";
			}
			stop();
			if (!widgetRegistered) watches.delete(key);
			redraw?.();
		};

		if (ctx.hasUI) {
			try {
				ctx.ui.setWidget(key, (tui, theme) => {
					redraw = () => tui.requestRender();
					return {
						render(width) {
							const notices = frame.notice?.split("\n").map(line => clipGraphText(line, width));
							const noticeLines = notices ? (frame.graph ? notices.length : 1) : 0;
							const maxHeight = frame.graph?.maxHeight ?? deriveWidgetMaxHeight(tui, noticeLines);
							const graphModel = frame.graph && maxHeight !== undefined && frame.graph.maxHeight === undefined
								? { ...frame.graph, maxHeight }
								: frame.graph;
							const lines = graphModel ? renderGraph(graphModel, width, theme).split("\n") : [];
							if (notices) lines.unshift(...(frame.graph ? notices : [clipGraphText(`Run ${taskId} · ${notices[0]}`, width)]));
							return lines;
						},
						invalidate() {},
						dispose() {
							widgetRegistered = false;
							redraw = undefined;
							if (!auto) stop();
						},
					};
				});
				widgetRegistered = true;
			} catch { /* A frontend can expose setWidget without supporting widgets. */ }
		}
		if ((widgetRegistered || auto) && !settled(status)) {
			timer = setInterval(() => {
				if (refreshing) return;
				try {
					const current = readStatus(taskId, ctx.cwd, announce);
					if (current instanceof Promise) {
						refreshing = true;
						void current.then(update, readFailed).finally(() => { refreshing = false; });
					} else update(current);
				} catch (error) { readFailed(error); }
			}, 2000);
			timer.unref();
		}
		if (widgetRegistered || timer) watches.set(key, {
			taskId, cwd: ctx.cwd, frame, stop,
			hasWidget: () => widgetRegistered,
			removeWidget() {
				removeWidget();
				if (!auto || stopped) {
					stop();
					watches.delete(key);
				}
			},
		});
		else watches.delete(key);
	}

	return {
		attach(taskId: string, ctx: ExtensionContext, initialStatus?: RunStatus, options?: { pruneFinished?: boolean }) {
			const attachedIn = session;
			const key = `bootstrap-${taskId}`;
			const finishAttach = (resolved: RunStatus) => {
				if (session !== attachedIn) return;
				if (options?.pruneFinished) {
					const pruning = pruneFinishedWatches(key);
					if (pruning) {
						return pruning.then(() => {
							if (session === attachedIn) attach(taskId, ctx, resolved);
						});
					}
				}
				attach(taskId, ctx, resolved);
			};
			const status = initialStatus ?? readStatus(taskId, ctx.cwd);
			if (status instanceof Promise) {
				return status.then(current => finishAttach(current));
			}
			return finishAttach(status);
		},
		attachedTaskIds(): string[] {
			return [...watches.values()].filter(watch => watch.hasWidget()).map(watch => watch.taskId);
		},
		clear() {
			for (const watch of watches.values()) watch.removeWidget();
		},
		reset() {
			session++;
			for (const watch of watches.values()) {
				watch.stop();
				watch.removeWidget();
			}
			watches.clear();
		},
	};
}
