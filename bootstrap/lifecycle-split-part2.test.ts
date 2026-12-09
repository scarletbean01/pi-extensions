import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createManagerAuthority, revokeManagerAuthority } from "../factory/authority.ts";
import { factoryOperations } from "../factory/operations.ts";
import { runCancelPath } from "./cancellation.ts";
import {
	BootstrapService,
	buildAgentPiArgs,
	executableOnPath,
	HOST_LAUNCH_CONCURRENCY,
	launchCommand,
	MAX_WAIT_MS,
	MissingSteeringSessionError,
	normalizeAgents,
	requestForm,
	selectAgents,
	shellQuote,
	STAGED_PLAN_MAX_BYTES,
	STAGED_PLAN_MAX_CLOCK_SKEW_MS,
	STAGED_PLAN_TTL_MS,
	STAGED_PLAN_VERSION,
	type AgentState,
	type CancelOptions,
	type CancelResult,
	type ExecResult,
	type Executor,
	type GenerateRequest,
	type PlannedNode,
	type PlanPreview,
	type ReadOnlyReport,
	type RequestedAgent,
	type ResolvedNodeIsolation,
	type RunStatus,
	type StagedPlanRecord,
	type SteeringDisplayNote,
	type SteeringProjection,
} from "./lifecycle.ts";
import {
	observeList,
	observeStatus,
	observeStatusForVisibility,
	readOnlyReport as observeReadOnlyReport,
	settlementObservations as observeSettlement,
	type ObservationDeps,
} from "./observation.ts";
import { withRunLock } from "./session-store.ts";
import { model, notification, runFixture, serviceFixture, workerFromConfig } from "./test-support/chain-fixture.ts";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

function snapshotDirectoryBytes(dir: string): Map<string, Buffer> {
	const out = new Map<string, Buffer>();
	if (!existsSync(dir)) return out;
	const walk = (current: string, prefix: string) => {
		for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
			const full = join(current, entry.name);
			if (entry.isDirectory()) walk(full, rel);
			else if (entry.isFile()) out.set(rel, readFileSync(full));
		}
	};
	walk(dir, "");
	return out;
}

function assertSnapshotUnchanged(dir: string, before: Map<string, Buffer>, label: string): void {
	const after = snapshotDirectoryBytes(dir);
	assert.deepEqual([...after.keys()], [...before.keys()], `${label}: file set changed`);
	for (const [rel, bytes] of before) {
		assert.deepEqual(after.get(rel), bytes, `${label}: ${rel} mutated`);
	}
}

function observationDepsFor(service: BootstrapService): ObservationDeps {
	return {
		store: service.store,
		now: () => Date.now(),
		defaultCoordinationPath: () => service.defaultCoordinationPath(),
		snapshotFileHashCache: new Map(),
	};
}

test("facade compatibility exports, BootstrapService surface, and read-only observation import boundary", () => {
	// Compatibility exports remain callable/defined on lifecycle.ts.
	assert.equal(typeof BootstrapService, "function");
	assert.equal(typeof selectAgents, "function");
	assert.equal(typeof normalizeAgents, "function");
	assert.equal(typeof requestForm, "function");
	assert.equal(typeof shellQuote, "function");
	assert.equal(typeof buildAgentPiArgs, "function");
	assert.equal(typeof executableOnPath, "function");
	assert.equal(typeof launchCommand, "function");
	assert.equal(typeof MissingSteeringSessionError, "function");
	assert.equal(HOST_LAUNCH_CONCURRENCY, 4);
	assert.equal(MAX_WAIT_MS, 1_800_000);
	assert.equal(STAGED_PLAN_TTL_MS, 3_600_000);
	assert.equal(STAGED_PLAN_MAX_CLOCK_SKEW_MS, 5 * 60_000);
	assert.equal(STAGED_PLAN_MAX_BYTES, 512 * 1024);
	assert.equal(STAGED_PLAN_VERSION, 1);

	const _typeCheck: {
		agentState?: AgentState;
		cancelOptions?: CancelOptions;
		cancelResult?: CancelResult;
		execResult?: ExecResult;
		executor?: Executor;
		req?: GenerateRequest;
		planned?: PlannedNode;
		preview?: PlanPreview;
		readOnlyReport?: ReadOnlyReport;
		requested?: RequestedAgent;
		isolation?: ResolvedNodeIsolation;
		runStatus?: RunStatus;
		staged?: StagedPlanRecord;
		steeringNote?: SteeringDisplayNote;
		steeringProjection?: SteeringProjection;
	} = {};
	assert.deepEqual(_typeCheck, {});

	const expectedMethods = [
		"getEnvironment",
		"defaultCoordinationPath",
		"validateFactoryNonReleaseEvidence",
		"validateFactoryPreReleaseAbortAndExit",
		"isFactoryManagedRun",
		"plan",
		"stagePlan",
		"generateFromPlanId",
		"prepareDefinition",
		"prepareFromDefinition",
		"launchFromDefinition",
		"generate",
		"verifiedFactoryBinding",
		"list",
		"status",
		"statusForVisibility",
		"directionExhaustions",
		"directionRouting",
		"directionObservation",
		"settlementObservations",
		"retryFactoryDelivery",
		"recover",
		"waitForStatus",
		"autoReport",
		"report",
		"readOnlyReport",
		"statusWithCleanup",
		"cancel",
		"cancelFactoryRun",
		"cleanup",
		"hasRun",
		"isSteerableRun",
		"isActiveNonTerminalRun",
		"discoverSteerableRuns",
		"listSteerableRuns",
		"listSteerableNodes",
		"addSteeringNote",
		"listSteeringNotes",
		"cancelSteeringNote",
	] as const;
	for (const method of expectedMethods) {
		assert.equal(typeof BootstrapService.prototype[method], "function", `BootstrapService.${method} must remain on the facade`);
	}

	// Module import boundary: passive observation never imports mutating/lock/Host/repair modules.
	const observationSrc = readFileSync(join(repoRoot, "bootstrap", "observation.ts"), "utf8");
	const importSpecifiers = [...observationSrc.matchAll(/^\s*import\s+(?!type\b)[^;]*?\bfrom\s+"([^"]+)"/gm)].map(m => m[1]!);
	assert.ok(importSpecifiers.length > 0);
	for (const forbidden of ["./repair-cleanup.ts", "./launch.ts", "./recovery.ts", "./host.ts", "./lifecycle.ts"]) {
		assert.equal(importSpecifiers.includes(forbidden), false, `observation.ts must not runtime-import ${forbidden}`);
	}
});

test("passive observation (status, steering, settlement, recover inspect) never repairs dead feedback loops or auto-cleans", async t => {
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_000_000 });
	const f = await runFixture(t, {
		topology: "graph",
		task: "Passive observation boundary on dead feedback loop",
		project_cwd: process.cwd(),
		cleanup: "on_success",
		agents: [
			{ node_id: "build", persona: "first", sub_task: "Build", write_paths: ["src/a.ts"] },
			{
				node_id: "review",
				persona: "second",
				depends_on: ["build"],
				sub_task: "Review",
				output_contract: { required_fields: ["verdict"], properties: { verdict: { type: "string", enum: ["approve", "changes_requested"] } } },
				decision: { field: "verdict", approve: "approve", reject: "changes_requested", on_reject: "build", max_revisions: 2 },
			},
			{ node_id: "outside", persona: "first", sub_task: "Outside" },
		],
	}, new Map(), { simulateShutdown: true });

	const build = f.nodes.get("build")!;
	const review = f.nodes.get("review")!;
	await build.complete({ status: "success", summary: "Build 1", detail: "v1" });
	await review.deliverNotification(build);
	await review.complete({ status: "success", summary: "Reject 1", detail: "fix", outputs: { verdict: "changes_requested" } });
	build.vanish();

	const sessionBefore = snapshotDirectoryBytes(f.run.session_dir);
	const indexBefore = snapshotDirectoryBytes(f.service.store.indexRoot);
	const obsDeps = observationDepsFor(f.service);

	// 1. Passive observation seam reads dead feedback without writing finalize.json or releasing ownership.
	const passive = observeStatus(obsDeps, f.run.task_id);
	const passiveVis = observeStatusForVisibility(obsDeps, f.run.task_id);
	assert.equal(passive.agents.find(a => a.node_id === "review")?.execution, "needs_attention");
	assert.equal(passiveVis.agents.find(a => a.node_id === "review")?.execution, "needs_attention");
	assert.equal(existsSync(join(f.run.session_dir, `${review.config.instance_id}.finalize.json`)), false);
	assertSnapshotUnchanged(f.run.session_dir, sessionBefore, "observeStatus/observeStatusForVisibility session");
	assertSnapshotUnchanged(f.service.store.indexRoot, indexBefore, "observeStatus/observeStatusForVisibility index");

	// 2. Steering observation (even while invoking the service.status hook) never repairs or mutates disk.
	let statusHookCalls = 0;
	const origStatus = f.service.status.bind(f.service);
	(f.service as any).status = ((taskId: string, cwd?: string) => {
		statusHookCalls++;
		return origStatus(taskId, cwd);
	}) as typeof f.service.status;
	try {
		assert.equal(f.service.isSteerableRun(f.run.task_id, f.cwd), true);
		assert.equal(f.service.isActiveNonTerminalRun(f.run.task_id, f.cwd), true);
		const discovered = f.service.discoverSteerableRuns(f.cwd);
		assert.deepEqual(discovered.runs.map(r => r.task_id), [f.run.task_id]);
		assert.deepEqual(f.service.listSteerableNodes(f.run.task_id, f.cwd).map(n => n.node_id), ["outside"]);
		assert.deepEqual(f.service.listSteeringNotes(f.run.task_id, { cwd: f.cwd }), []);
		assert.ok(statusHookCalls >= 1, "steering observation still routes through BootstrapService.status hook");
	} finally {
		(f.service as any).status = origStatus;
	}
	assert.equal(existsSync(join(f.run.session_dir, `${review.config.instance_id}.finalize.json`)), false);
	assertSnapshotUnchanged(f.run.session_dir, sessionBefore, "steering observation session");
	assertSnapshotUnchanged(f.service.store.indexRoot, indexBefore, "steering observation index");

	// 3. Settlement observations, list, and recover(inspect) never mutate or repair.
	const settlement = f.service.settlementObservations(f.run.task_id, f.cwd);
	assert.equal(settlement.outcome, "needs_attention");
	assert.equal(observeSettlement(obsDeps, f.run.task_id, f.cwd).outcome, "needs_attention");
	assert.equal(observeList(obsDeps, 10).length, 1);
	assert.equal((await f.service.recover(f.run.task_id, { action: "inspect" })).action, "inspect");
	assertSnapshotUnchanged(f.run.session_dir, sessionBefore, "settlement/list/inspect session");
	assertSnapshotUnchanged(f.service.store.indexRoot, indexBefore, "settlement/list/inspect index");

	// 4. Direct service.status() retains compatibility repair for standalone runs.
	const repaired = f.service.status(f.run.task_id);
	assert.equal(repaired.agents.find(a => a.node_id === "review")?.finalized, true);
	assert.equal(existsSync(join(f.run.session_dir, `${review.config.instance_id}.finalize.json`)), true);
});

test("passive observation never auto-cleans an eligible on_success run, while statusWithCleanup does", async t => {
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1_000_000 });
	const f = await runFixture(t, {
		topology: "graph",
		task: "Passive vs auto-cleanup boundary",
		project_cwd: process.cwd(),
		cleanup: "on_success",
		cleanup_settle_ms: 100,
		agents: [{ node_id: "build", persona: "first", sub_task: "Build" }],
	});
	const build = f.nodes.get("build")!;
	await build.complete({ status: "success", summary: "Done", detail: "ok" });
	t.mock.timers.tick(500);

	const sessionBefore = snapshotDirectoryBytes(f.run.session_dir);
	const indexBefore = snapshotDirectoryBytes(f.service.store.indexRoot);
	const obsDeps = observationDepsFor(f.service);

	assert.equal(observeStatus(obsDeps, f.run.task_id).manifest.status, "applied");
	assert.equal(observeStatusForVisibility(obsDeps, f.run.task_id).manifest.status, "applied");
	assert.equal(f.service.status(f.run.task_id).manifest.status, "applied");
	assert.equal(f.service.isSteerableRun(f.run.task_id, f.cwd), false);
	assert.equal(f.service.isActiveNonTerminalRun(f.run.task_id, f.cwd), false);
	assert.equal(f.service.settlementObservations(f.run.task_id, f.cwd).outcome, "succeeded");
	assert.equal(f.service.settlementObservations(f.run.task_id, f.cwd).execution_settlement.state, "settled");
	assertSnapshotUnchanged(f.run.session_dir, sessionBefore, "eligible auto-clean passive session");
	assertSnapshotUnchanged(f.service.store.indexRoot, indexBefore, "eligible auto-clean passive index");

	const cleaned = await f.service.statusWithCleanup(f.run.task_id);
	assert.equal(cleaned.manifest.status, "cleaned");
	assert.equal(cleaned.manifest.cleanup_trigger, "auto");
});

test("factory readOnlyReport stays strictly read-only on incomplete or broken factory runs", async t => {
	const fx = serviceFixture(t, ["first", "second"]);
	const dbPath = join(fx.root, "factories.sqlite");
	const coordPath = join(fx.root, "factory-coordination.sqlite");
	const ops = factoryOperations(dbPath, fx.service, { coordinationPath: coordPath });
	const auth = createManagerAuthority({ pi_session_id: "mgr-obs-ro" });
	t.after(() => revokeManagerAuthority(auth));
	const fac = ops({
		action: "publish",
		name: "obs-ro-boundary",
		sessionModel: { provider: "provider", id: "model", thinkingLevel: "medium" },
		draft: {
			topology: "graph",
			task: "Factory readOnlyReport passive check",
			project_cwd: fx.cwd,
			agents: [
				{ node_id: "build", persona: "first", sub_task: "Build" },
				{
					node_id: "review",
					persona: "second",
					depends_on: ["build"],
					sub_task: "Review",
					output_contract: { required_fields: ["verdict"], properties: { verdict: { type: "string", enum: ["approve", "changes_requested"] } } },
					decision: { field: "verdict", approve: "approve", reject: "changes_requested", on_reject: "build", max_revisions: 2 },
				},
			],
		},
	});
	ops({ action: "resume", factory_id: fac.factory_id, authority: auth });
	ops({ action: "submit", factory_id: fac.factory_id, reference: "ref-ro-obs", brief: "Work", authority: auth });
	const launched = await ops({ action: "launch", factory_id: fac.factory_id, authority: auth });

	const build = workerFromConfig(t, join(launched.manifest.session_dir, `${launched.manifest.pane_manifest[0].instance_id}.config.json`), { model });
	const review = workerFromConfig(t, join(launched.manifest.session_dir, `${launched.manifest.pane_manifest[1].instance_id}.config.json`), { model });
	await build.start();
	await review.start();
	await build.beforeStart();
	await review.beforeStart();
	await build.complete({ status: "success", summary: "Built", detail: "ok" });
	await review.beforeStart(notification(build, review));
	await review.deliverFollowUps();
	await review.complete({ status: "success", summary: "Rejected", detail: "fix", outputs: { verdict: "changes_requested" } });
	build.vanish();

	const sessionBefore = snapshotDirectoryBytes(launched.manifest.session_dir);
	const indexBefore = snapshotDirectoryBytes(fx.service.store.indexRoot);

	const rep = fx.service.readOnlyReport(launched.task_id, fx.cwd);
	const directRep = observeReadOnlyReport(observationDepsFor(fx.service), launched.task_id, fx.cwd);
	assert.equal(rep.read_only, true);
	assert.equal(rep.complete, false);
	assert.equal(directRep.complete, false);
	assert.equal(existsSync(join(launched.manifest.session_dir, `${launched.manifest.pane_manifest[1].instance_id}.finalize.json`)), false);
	assertSnapshotUnchanged(launched.manifest.session_dir, sessionBefore, "factory readOnlyReport session");
	assertSnapshotUnchanged(fx.service.store.indexRoot, indexBefore, "factory readOnlyReport index");
});

test("direct-run pre-lock cancellation intent is written while launch lock is held and run-lock protocol serializes cancel/recover/cleanup", async t => {
	const fx = serviceFixture(t, ["first", "second"]);
	const taskId = "task-prelock-cancel-07";
	const sessionDir = join(fx.cwd, ".pi", "agent-sessions", taskId);
	mkdirSync(sessionDir, { recursive: true });
	const manifest = {
		version: 2 as const,
		task_id: taskId,
		token: "tok-prelock",
		topology: "chain" as const,
		project_cwd: fx.cwd,
		session_dir: sessionDir,
		created_at: new Date().toISOString(),
		status: "launching" as const,
		phase: "waiting-ready",
		host_backend: "herdr" as const,
		workspace_id: "origin-workspace",
		pane_manifest: [
			{
				instance_id: "a1-first",
				node_id: "first",
				persona_name: "first",
				attempt_id: "a1-first",
				label: `${taskId}:a1-first`,
				tab_id: "t1",
				pane_id: "p1",
				terminal_id: "term1",
				status: "waiting_ready" as const,
			},
			{
				instance_id: "a2-second",
				node_id: "second",
				persona_name: "second",
				attempt_id: "a2-second",
				predecessor: "a1-first",
				label: `${taskId}:a2-second`,
				tab_id: "t2",
				pane_id: "p2",
				terminal_id: "term2",
				status: "waiting_ready" as const,
			},
		],
	};
	fx.service.store.save(manifest);

	let releaseLock!: () => void;
	const lockEntered = new Promise<void>(resolveEntered => {
		void withRunLock(join(fx.service.store.indexRoot, taskId), async () => {
			resolveEntered();
			await new Promise<void>(resolveRelease => { releaseLock = resolveRelease; });
		});
	});
	await lockEntered;

	let cancelFinishedWhileLocked = false;
	const cancelPromise = fx.service.cancel(taskId, { reason: "Operator pre-lock abort", cwd: fx.cwd }).then(res => {
		cancelFinishedWhileLocked = true;
		return res;
	});

	// Poll briefly for pre-lock cancel intent that the readiness barrier observes.
	const deadline = Date.now() + 2000;
	while (!existsSync(runCancelPath(sessionDir)) && Date.now() < deadline) {
		await new Promise(resolve => setTimeout(resolve, 10));
	}
	assert.equal(existsSync(runCancelPath(sessionDir)), true, "pre-lock cancel.json must be written before the launch lock releases");
	assert.equal(existsSync(join(sessionDir, "a1-first.cancel.json")), true, "pre-lock node cancel intent must be written");
	assert.equal(existsSync(join(sessionDir, "abort.json")), true, "pre-lock abort.json must be written");
	assert.equal(cancelFinishedWhileLocked, false, "cancel() must wait on the run lock before finishing reconciliation/dispositions");

	releaseLock();
	const cancelResult = await cancelPromise;
	assert.deepEqual(cancelResult.cancelled, ["first", "second"]);
	assert.equal(cancelResult.manifest.status, "error");
	assert.equal(cancelResult.manifest.phase, "interrupted");

	// Hold run lock again and verify cleanup() and recover(retry_delivery) block on the lock protocol (aborting cleanly via signal).
	let releaseLock2!: () => void;
	const lock2Entered = new Promise<void>(resolveEntered => {
		void withRunLock(join(fx.service.store.indexRoot, taskId), async () => {
			resolveEntered();
			await new Promise<void>(resolveRelease => { releaseLock2 = resolveRelease; });
		});
	});
	await lock2Entered;
	const abortCleanup = new AbortController();
	const abortRecover = new AbortController();
	setTimeout(() => {
		abortCleanup.abort();
		abortRecover.abort();
	}, 40);
	await assert.rejects(
		() => fx.service.cleanup(taskId, undefined, false, fx.cwd, abortCleanup.signal),
		/Bootstrap cancelled/,
	);
	await assert.rejects(
		() => fx.service.recover(taskId, { action: "retry_delivery", agent: "second" }, { cwd: fx.cwd, signal: abortRecover.signal }),
		/Bootstrap cancelled/,
	);
	releaseLock2();

	const cleaned = await fx.service.cleanup(taskId, undefined, false, fx.cwd);
	assert.equal(cleaned.status, "cleaned");
});
