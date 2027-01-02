import type { Inspection, ReleasedFactoryRun } from "../operations.ts";
import { nodeFailureSummary } from "../failure-summary.ts";
import { aggregateRun } from "../../bootstrap/outcomes.ts";
import { inboundEdgesOf } from "../../bootstrap/session-store.ts";
import {
  assertRegularFileIfExists,
  resolveRunObservations,
  type ResolvedRunObservations,
} from "./attempt-resolution.ts";
import { headSummary, nodeLink, type TypedAbsence } from "./inspect.ts";
import { deletionMarkerFields, sanitizeOperatorText, sanitizeOutputText } from "./sanitize.ts";

export { assertRegularFileIfExists };

const SAVED_REPORT_MAX_CHARS = 2000;

function projectGraph(
  factoryId: string,
  release: ReleasedFactoryRun,
  blockedPaths: readonly string[],
  onRunObservations?: (resolved: ResolvedRunObservations) => void,
) {
  const resolved = resolveRunObservations(factoryId, release, blockedPaths);
  onRunObservations?.(resolved);
  const { observations, depEdges, bound_version, definition } = resolved;
  const nodeIds = new Set(definition.agents.map(entry => entry.node.node_id));
  const feedbackEdges: Array<{
    from: string;
    to: string;
    kind: "feedback";
    field: string;
    approve: string;
    reject: string;
    reject_exit_codes?: number[];
    max_revisions: number;
    on_exhausted: "needs_attention" | "failed";
    loop_body: string[];
    target_link: ReturnType<typeof nodeLink>;
  }> = [];
  const joins: Array<{
    node_id: string;
    policy: "all_success" | "allow_partial";
    sources: string[];
    source_links: Array<ReturnType<typeof nodeLink>>;
  }> = [];

  const nodes = definition.agents.map(entry => {
    const node = entry.node;
    const obs = observations.get(node.node_id)!;
    const inbound = inboundEdgesOf(node);
    const configLink = nodeLink(nodeIds, factoryId, bound_version, node.node_id);
    if (inbound.length > 1) {
      joins.push({
        node_id: node.node_id,
        policy: node.join_policy ?? "all_success",
        sources: inbound,
        source_links: inbound.map(dep => nodeLink(nodeIds, factoryId, bound_version, dep)),
      });
    }
    if (entry.decision) {
      feedbackEdges.push({
        from: node.node_id,
        to: entry.decision.on_reject,
        kind: "feedback",
        field: entry.decision.field,
        approve: entry.decision.approve,
        reject: entry.decision.reject,
        ...(entry.decision.reject_exit_codes ? { reject_exit_codes: [...entry.decision.reject_exit_codes] } : {}),
        max_revisions: entry.decision.max_revisions,
        on_exhausted: entry.decision.on_exhausted,
        loop_body: [...entry.decision.loop_body],
        target_link: nodeLink(nodeIds, factoryId, bound_version, entry.decision.on_reject),
      });
    }
    const loopInfo = obs.loop ? {
      attempt: obs.corrupt_or_unverified ? 1 : obs.attempt_number,
      max_attempts: obs.max_attempts,
      parked: Boolean(obs.parked),
      finalized: Boolean(obs.finalized),
      ...(obs.last_verdict ? { last_verdict: obs.last_verdict } : {}),
    } : undefined;
    const isCommand = node.kind === "command" || ("kind" in entry && entry.kind === "command");
    const isDelegate = node.kind === "delegate" || ("kind" in entry && entry.kind === "delegate");
    const agentEntry = (isCommand || isDelegate) ? undefined : (entry as Exclude<typeof entry, { kind: "command" | "delegate" }>);
    const ladderInfo = obs.ladder ? {
      model: sanitizeOperatorText(obs.ladder.model, 256, blockedPaths),
      ...(obs.ladder.thinking ? { thinking: sanitizeOperatorText(obs.ladder.thinking, 64, blockedPaths) } : {}),
      rung: obs.ladder.rung,
      total_rungs: obs.ladder.total_rungs,
      try_in_rung: obs.ladder.try_in_rung,
      rung_tries: obs.ladder.rung_tries,
      ...(obs.ladder.skipped_rungs?.length ? {
        skipped_rungs: obs.ladder.skipped_rungs.map(s => ({
          rung: s.rung,
          model: sanitizeOperatorText(s.model, 256, blockedPaths),
          ...(s.cause ? { cause: sanitizeOperatorText(s.cause, 128, blockedPaths) } : {}),
        })),
      } : {}),
      ...(obs.ladder.fallback_persona ? { fallback_persona: sanitizeOperatorText(obs.ladder.fallback_persona, 128, blockedPaths) } : {}),
    } : undefined;
    const nodeModel = ladderInfo
      ? ladderInfo.model
      : agentEntry && typeof agentEntry.model === "string" && agentEntry.model.trim()
        ? sanitizeOperatorText(agentEntry.model.trim(), 256, blockedPaths)
        : undefined;
    const attemptIdForLive = obs.corrupt_or_unverified ? undefined : obs.attempt_id;
    return {
      id: node.node_id,
      kind: node.kind ?? "agent",
      ...(nodeModel ? { model: nodeModel } : {}),
      ...(ladderInfo ? { ladder: ladderInfo } : {}),
      ...(attemptIdForLive !== undefined ? { attempt_id: attemptIdForLive } : {}),
      status: obs.status,
      status_text: obs.status_text,
      ...(obs.reason !== undefined ? { reason: obs.reason } : {}),
      ...(obs.parked ? { parked: true } : {}),
      ...(inbound.length > 1 ? { join: { policy: node.join_policy ?? "all_success", sources: inbound } } : {}),
      current_attempt: {
        attempt_id: attemptIdForLive ?? { absence: "evidence unavailable" as TypedAbsence, explanation: "Current attempt identity could not be verified." },
        attempt_number: obs.corrupt_or_unverified ? 1 : obs.attempt_number,
        max_attempts: obs.max_attempts,
        instance_id: obs.instance_id,
        status: obs.status,
        status_text: obs.status_text,
        ...(obs.reason !== undefined ? { reason: obs.reason } : {}),
        resource_state: obs.resource_state,
        process_state: obs.process_state,
        ...(obs.started_at ? { started_at: obs.started_at } : {}),
        ...(obs.updated_at ? { updated_at: obs.updated_at } : {}),
        ...(obs.completed_at ? { completed_at: obs.completed_at } : {}),
        ...(obs.waiting_for_human_since ? { waiting_for_human_since: obs.waiting_for_human_since } : {}),
        ...(obs.result_status ? { result_status: obs.result_status } : {}),
        ...(obs.summary ? { summary: obs.summary } : {}),
        ...(obs.causes ? { causes: obs.causes } : {}),
        ...(loopInfo ? { loop: loopInfo } : {}),
        ...(obs.command ? { command: obs.command } : {}),
        ...(obs.waiting_on?.length ? { waiting_on: obs.waiting_on } : {}),
        configuration: configLink,
      },
      ...("href" in configLink ? { configuration_url: configLink.href } : {}),
      configuration_link: configLink,
    };
  });

  const edges = [
    ...depEdges,
    ...feedbackEdges.map(({ target_link: _link, ...rest }) => rest),
  ];
  let failureCause: string | undefined;
  for (const status of ["failed", "needs_attention", "partial", "blocked"]) {
    for (const [id, observation] of observations) {
      if (observation.status !== status) continue;
      const failure = nodeFailureSummary(observation, resolved.runBlockedPaths);
      if (failure) { failureCause = sanitizeOperatorText(`${id}: ${failure.summary}`, 240, resolved.runBlockedPaths); break; }
    }
    if (failureCause) break;
  }
  return {
    evidence: "available" as const,
    ...(failureCause ? { failure_cause: failureCause } : {}),
    bound_version,
    topology: definition.topology,
    nodes,
    edges,
    joins,
    feedback_edges: feedbackEdges,
  };
}

function endedHeadExtras(
  head_status: Inspection["head_status"],
  head: ReturnType<typeof headSummary>,
  baseReason: string,
) {
  const waitingBlocked = Boolean(head_status.input_id)
    && !head_status.eligible
    && Boolean(head_status.blocking_kind)
    && head_status.blocking_kind !== "empty";
  if (!waitingBlocked) {
    return { reason: baseReason, head_status: head };
  }
  const wcf = head_status.without_control_fence;
  const wcfSummary = head.without_control_fence as Record<string, unknown> | undefined;
  const wcfSentence = wcf && !wcf.eligible && wcf.blocking_kind && wcf.blocking_kind !== "empty" && wcfSummary?.explanation
    ? ` Without the stop fence: ${String(wcfSummary.explanation)}`
    : "";
  return {
    reason: `${baseReason} ${String(head.explanation)}${wcfSentence}`,
    head_status: head,
    launch_blocker: head.blocker,
  };
}

/** Projects only observations from the selected factory's verified release, never generic run status. */
export function liveSnapshot(
  inspection: Inspection,
  releases: ReleasedFactoryRun[],
  blockedPaths: readonly string[] = [],
  onRunObservations?: (resolved: ResolvedRunObservations) => void,
  retained?: { kind: string; release?: ReleasedFactoryRun; explanation?: string },
) {
  const { factory, attempts, capacity, head_status } = inspection;
  const deletionFields = deletionMarkerFields(inspection, blockedPaths);
  const base = { factory_id: factory.factory_id, current_version: factory.current_version, checked_at: new Date().toISOString(), ...deletionFields };
  const uncertain = (reason: string) => ({
    ...base,
    state: "uncertain",
    reason,
    run: null,
    graph: { evidence: "unavailable" as const, absence: "evidence unavailable" as const, explanation: reason },
  });
  const anyActiveAuthorized = attempts.filter(a => !a.historical && a.release_authorized);
  const active = anyActiveAuthorized.filter(a => a.state === "released");
  const badHistoricalReleased = attempts.some(
    a => ((a.state === "settled" || a.state === "cleared") && (!a.release_authorized || !a.settlement || Boolean(a.uncertainty?.length)))
      || (a.state === "proven_not_released" && a.release_authorized),
  );
  const contradictoryHistoricalReleased = attempts.some(
    a => a.historical && a.release_authorized && a.state === "released",
  );
  const hasCurrentAttempt = attempts.some(a => !a.historical);
  const headExplainsFactoryHold = head_status.blocking_kind === "factory_held" || head_status.without_control_fence?.blocking_kind === "factory_held";
  const contradictoryFactoryHold = capacity.factory_slot === "held" && !hasCurrentAttempt && !headExplainsFactoryHold;
  const hasUncertainty = Boolean(
    inspection.uncertainty.length ||
    inspection.current_error ||
    inspection.control_error ||
    head_status.blocking_kind === "uncertain" ||
    capacity.factory_slot === "uncertain" ||
    capacity.checkout_slot === "uncertain" ||
    badHistoricalReleased ||
    contradictoryHistoricalReleased ||
    contradictoryFactoryHold,
  );
  const deletedAt = "deletion" in deletionFields ? deletionFields.deletion?.deleted_at : undefined;
  const deletedReason = deletedAt ? `Factory was permanently deleted at ${deletedAt}.` : "Factory is permanently deleted.";
  if (inspection.deleted) {
    if (anyActiveAuthorized.length || releases.length || hasUncertainty || capacity.factory_slot === "held") {
      return uncertain("Deleted factory has contradictory release or launch evidence.");
    }
    if (!retained || retained.kind === "none") {
      return {
        ...base,
        state: "deleted",
        reason: deletedReason,
        run: null,
        graph: {
          evidence: "not applicable" as const,
          absence: "not applicable" as const,
          explanation: "This factory is deleted; no live run graph is active.",
        },
      };
    }
  }
  if (anyActiveAuthorized.length || releases.length) {
    if (
      anyActiveAuthorized.length !== 1 ||
      active.length !== 1 ||
      releases.length !== 1 ||
      Boolean(active[0].uncertainty?.length) ||
      badHistoricalReleased ||
      contradictoryHistoricalReleased ||
      Boolean(inspection.control_error) ||
      Boolean(inspection.uncertainty.length) ||
      active[0].attempt_id !== releases[0].attempt_id ||
      active[0].bound_version !== releases[0].bound_version ||
      active[0].task_id !== releases[0].manifest.task_id ||
      releases[0].manifest.factory_managed?.factory_id !== factory.factory_id ||
      releases[0].manifest.factory_managed?.attempt_id !== active[0].attempt_id ||
      capacity.factory_slot !== "held" ||
      capacity.checkout_slot !== "held"
    ) {
      return uncertain("The current release could not be verified against its run and capacity records.");
    }
    const attempt = active[0];
    try {
      const graph = projectGraph(factory.factory_id, releases[0], blockedPaths, onRunObservations);
      const outcome = aggregateRun(graph.nodes.map(node => node.status));
      const baseFields = {
        ...base,
        state: outcome.terminal ? "ended" : "running",
        run: { run_id: attempt.task_id, attempt_id: attempt.attempt_id, bound_version: attempt.bound_version, ...(attempt.release_authorized_at ? { started_at: attempt.release_authorized_at } : {}) },
        graph,
        outcome: outcome.state,
        settlement: attempt.settlement?.execution_settlement.state ?? "unsettled",
        capacity_release: "held",
      };
      if (outcome.terminal) {
        return {
          ...baseFields,
          ...endedHeadExtras(head_status, headSummary(head_status, inspection), "All nodes have recorded terminal outcomes."),
        };
      }
      return {
        ...baseFields,
        reason: "The run has a verified factory release.",
      };
    } catch {
      return uncertain("The run topology could not be verified against its bound definition.");
    }
  }
  if (hasUncertainty) {
    return uncertain("Factory launch or release evidence is incomplete or contradictory.");
  }
  const head = headSummary(head_status, inspection);
  const unreleased = attempts.findLast(a => !a.historical && !a.release_authorized);
  if (unreleased) {
    const explanation = unreleased.state === "reserved"
      ? `Launch attempt ${unreleased.attempt_id} is reserved and has not been authorized for release; no live run graph exists.`
      : `Launch attempt ${unreleased.attempt_id} ended before release (${unreleased.state}); no live run graph exists.`;
    const reason = head_status.blocking_kind && head_status.blocking_kind !== "empty"
      ? String(head.explanation)
      : explanation;
    return {
      ...base,
      state: "blocked",
      reason,
      run: null,
      head_status: head,
      graph: {
        evidence: "not applicable" as const,
        absence: "not applicable" as const,
        explanation,
      },
    };
  }
  const ended = attempts.findLast(
    a => a.release_authorized && (a.state === "settled" || a.state === "cleared") && a.settlement && !a.uncertainty?.length,
  );
  if (ended?.settlement) {
    const baseReason = ended.state === "cleared"
      ? "The most recent released run's capacity holds were cleared by an operator."
      : "The most recent released run has a durable settlement.";
    let graph: ReturnType<typeof projectGraph> | undefined;
    if (retained?.release?.attempt_id === ended.attempt_id) {
      try { graph = projectGraph(factory.factory_id, retained.release, blockedPaths, onRunObservations); } catch { /* Settlement is independent of retained evidence. */ }
    }
    return {
      ...base,
      state: "ended",
      // A Deleted factory keeps its retained run inspectable, but has no queue head or launch blocker.
      ...(inspection.deleted ? { reason: `${deletedReason} ${baseReason}` } : endedHeadExtras(head_status, head, baseReason)),
      run: { run_id: ended.task_id, attempt_id: ended.attempt_id, bound_version: ended.bound_version, ...(ended.release_authorized_at ? { started_at: ended.release_authorized_at } : {}) },
      // With the run's own evidence gone, the report saved for its Restart is what still says why it ended.
      ...(!graph && inspection.ended_restart_report?.attempt_id === ended.attempt_id ? { restart_report: {
        restart_seq: inspection.ended_restart_report.restart_seq,
        max_restarts: inspection.ended_restart_report.max_restarts,
        summary: sanitizeOutputText(inspection.ended_restart_report.report_text, SAVED_REPORT_MAX_CHARS, blockedPaths),
      } } : {}),
      graph: graph ?? {
        evidence: "unavailable" as const,
        absence: "evidence unavailable" as const,
        explanation: retained?.explanation ?? "Retained run topology could not be verified.",
      },
      outcome: ended.settlement.outcome,
      settlement: ended.settlement.execution_settlement.state,
      capacity_release: ended.settlement.capacity_release,
    };
  }
  const isIdle = !head_status.eligible && (
    (head_status.blocking_kind === "empty" && capacity.factory_slot === "free" && capacity.checkout_slot === "free") ||
    (head_status.blocking_kind === "unmanaged" && capacity.factory_slot === "free" && capacity.checkout_slot === "free")
  );
  const state = head_status.eligible ? "waiting" : isIdle ? "idle" : "blocked";
  const reason = state === "waiting"
    ? "An admitted input is eligible and waiting to launch."
    : head_status.blocking_kind === "unmanaged" && capacity.checkout_slot === "held"
      ? "The factory is unmanaged and the target checkout slot is held by another factory or run."
      : state === "blocked" && (head_status.blocking_kind === "empty" || !head_status.blocking_kind)
        ? "A capacity hold blocks launching for this factory."
        : String(head.explanation);
  if (factory.management === "unmanaged") {
    return {
      ...base,
      state,
      reason,
      run: null,
      head_status: head,
      graph: {
        evidence: "not applicable" as const,
        absence: "not applicable" as const,
        explanation: "Live run graph applies only after a factory is managed and releases a run.",
      },
    };
  }
  return {
    ...base,
    state,
    reason,
    run: null,
    head_status: head,
    graph: {
      evidence: "not applicable" as const,
      absence: "no records" as const,
      explanation: "No verified released run has been recorded for this factory.",
    },
  };
}
