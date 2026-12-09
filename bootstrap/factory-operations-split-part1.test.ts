import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	assertFactoryStoreNotDeleted,
	assertFactoryStoreNotDeletedIgnoringHotJournal,
	createManagerAuthority,
	defaultFactoryStorePath,
	factoryOperations,
	formatDeletedFactoryError,
	heldReleasedAttempt,
	inspectLaunchEvidence,
	MAX_BRIEF_BYTES,
	MAX_QUEUED_INPUTS,
	MAX_REFERENCE_BYTES,
	readFactoryDeletion,
	revokeManagerAuthority,
	summarizeNodePolicies,
	validateFactoryToken,
	validateSubmissionReference,
	type AttemptSettlement,
	type AttemptSummary,
	type AttentionItem,
	type BindingView,
	type CapacityView,
	type ClearanceDecision,
	type ClearanceEligibility,
	type ClearanceRecord,
	type ClearanceTarget,
	type ConstraintConfirmationBinding,
	type ConstraintConfirmationTarget,
	type ConstraintConflictDecision,
	type ConstraintConflictTarget,
	type DeleteFactoryResult,
	type DeleteFactoryTarget,
	type ExhaustionConfirmation,
	type Factory,
	type FactoryCancellationTarget,
	type FactoryDeletionInfo,
	type FactoryIdentity,
	type FactoryNodePolicySummary,
	type FactoryOperationsOptions,
	type FactoryRead,
	type FactoryVersionSummary,
	type HeadStatus,
	type InputDisposition,
	type InputReceipt,
	type Inspection,
	type LaunchCommitBoundary,
	type LaunchResult,
	type ManagementState,
	type ManagerAuthority,
	type ProposalsListResult,
	type ReleasedFactoryRun,
	type RequestsListResult,
	type RetirementDiagnostic,
	type RuntimeAssumptions,
	type SessionBinding,
	type UpdateResult,
} from "../factory/operations.ts";
import { hasUnretiredSupersededManagedRun } from "../factory/storage.ts";
import type { GenerateRequest } from "./lifecycle.ts";
import { serviceFixture } from "./test-support/chain-fixture.ts";

const sessionModel = { provider: "test-provider", id: "test-model", thinkingLevel: "medium" };
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

test("module boundary: factory/storage.ts is the sole SQLite connection/attachment owner and reuses factory-records codecs", () => {
	const storageSrc = readFileSync(join(repoRoot, "factory", "storage.ts"), "utf8");
	const inspectionSrc = readFileSync(join(repoRoot, "factory", "inspection.ts"), "utf8");
	const publicationSrc = readFileSync(join(repoRoot, "factory", "publication.ts"), "utf8");
	const operationsSrc = readFileSync(join(repoRoot, "factory", "operations.ts"), "utf8");

	assert.match(storageSrc, /from\s+"\.\.\/bootstrap\/factory-records\.ts"/);
	assert.match(storageSrc, /\bnew DatabaseSync\b/);
	assert.match(storageSrc, /\bopenPassiveDatabase\b/);
	assert.match(storageSrc, /\bopenPreflightConnection\b/);
	assert.match(storageSrc, /\bopenWritableDb\b/);
	assert.match(storageSrc, /\bopenWritableWithCoord\b/);

	for (const [name, src] of [
		["factory/inspection.ts", inspectionSrc],
		["factory/publication.ts", publicationSrc],
		["factory/operations.ts", operationsSrc],
	] as const) {
		assert.doesNotMatch(src, /\bnew DatabaseSync\b/, `${name} must open SQLite only through factory/storage.ts`);
		assert.doesNotMatch(src, /\bATTACH DATABASE\b/, `${name} must attach coord only through factory/storage.ts`);
		assert.doesNotMatch(src, /PRAGMA\s+(?:journal_mode|synchronous|query_only|busy_timeout)/, `${name} must configure SQLite pragmas only through factory/storage.ts`);
	}
});

test("passive receipt lookup and other non-inspect reads do not require or touch the coordination database", t => {
	const run = serviceFixture(t);
	const dbPath = join(run.root, "factories.sqlite");
	const coordPath = join(run.root, "coord-symlink.sqlite");
	const draft: GenerateRequest = {
		project_cwd: run.cwd,
		topology: "graph",
		task: "Passive coord boundary test",
		agents: [{ persona: "first", node_id: "build", sub_task: "Build" }],
	};
	const ops = factoryOperations(dbPath, run.service, { coordinationPath: coordPath });
	const fac = ops({ action: "publish", name: "passive-coord-test", draft, sessionModel });
	const auth = createManagerAuthority({ pi_session_id: "mgr-passive" });
	t.after(() => revokeManagerAuthority(auth));
	ops({ action: "resume", factory_id: fac.factory_id, authority: auth });
	const submitted = ops({ action: "submit", factory_id: fac.factory_id, reference: "ref-no-coord", brief: "Brief body", authority: auth });

	// Place a symlink at coordPath (which assertPassiveDatabase rejects).
	const realTarget = join(run.root, "real-coord.sqlite");
	writeFileSync(realTarget, "");
	symlinkSync(realTarget, coordPath);

	const receipt = ops({ action: "receipt", factory_id: fac.factory_id, reference: "ref-no-coord" });
	assert.equal(receipt.input_id, submitted.input_id);
	assert.equal(receipt.brief, "Brief body");
	assert.equal(ops({ action: "list" }).length, 1);
	assert.equal(ops({ action: "identities" }).length, 1);
	assert.equal(ops({ action: "publication_target", factory_id: fac.factory_id }).current_version, "v1");
	assert.equal(ops({ action: "binding", factory_id: fac.factory_id, bound_version: "v1" }).bound_retained, true);
	assert.equal(ops({ action: "verify_manager", factory_id: fac.factory_id, authority: auth }).management, "managed");
	assert.deepEqual([...ops({ action: "proposals", factory_id: fac.factory_id })], []);

	// By contrast, inspect needs coordination continuity when coordPath exists and reports the symlink uncertainty rather than mutating.
	assert.throws(() => ops({ action: "inspect", factory_id: fac.factory_id }), /symlink/i);
});

test("passive inspect throws mapped hot-journal message on coordination DB and leaves journal intact", t => {
	const run = serviceFixture(t);
	const dbPath = join(run.root, "factories.sqlite");
	const coordPath = join(run.root, "factory-coordination.sqlite");
	const ops = factoryOperations(dbPath, run.service, { coordinationPath: coordPath });
	const draft: GenerateRequest = {
		project_cwd: run.cwd,
		topology: "graph",
		task: "Coord hot journal test",
		agents: [{ persona: "first", node_id: "build", sub_task: "Build" }],
	};
	const fac = ops({ action: "publish", name: "coord-hot", draft, sessionModel });

	const script = `import { DatabaseSync } from "node:sqlite";
		const db = new DatabaseSync(process.argv[1]);
		db.exec("PRAGMA journal_mode = DELETE; PRAGMA user_version = 2; CREATE TABLE checkout_holds(x TEXT);");
		db.exec("BEGIN IMMEDIATE;");
		db.prepare("INSERT INTO checkout_holds VALUES (?)").run("x".repeat(3 * 1024 * 1024));
		process.kill(process.pid, "SIGKILL");`;
	const killed = spawnSync(process.execPath, ["--input-type=module", "-e", script, coordPath]);
	assert.equal(killed.signal, "SIGKILL", killed.stderr?.toString());
	const journalPath = `${coordPath}-journal`;
	assert.equal(existsSync(journalPath), true, "expected real SQLite hot journal on coordination DB");
	const journalBefore = readFileSync(journalPath);

	assert.throws(
		() => ops({ action: "inspect", factory_id: fac.factory_id }),
		/Factory evidence is unreadable without recovering a hot SQLite journal; read-only inspection left it intact/,
	);
	assert.equal(existsSync(journalPath), true);
	assert.deepEqual(readFileSync(journalPath), journalBefore, "passive inspect must leave coord hot journal intact");
});

test("hasUnretiredSupersededManagedRun returns false on corrupt or hot-journal coord DB and fails closed on symlinked coord DB", t => {
	const run = serviceFixture(t);
	const dbPath = join(run.root, "factories.sqlite");
	const coordPath = join(run.root, "factory-coordination.sqlite");
	const ops = factoryOperations(dbPath, run.service, { coordinationPath: coordPath });
	const fac = ops({
		action: "publish",
		name: "superseded-corrupt-coord",
		draft: {
			project_cwd: run.cwd,
			topology: "graph",
			task: "Corrupt coord check",
			agents: [{ persona: "first", node_id: "build", sub_task: "Build" }],
		},
		sessionModel,
	});
	// 1. Corrupt coordination file -> returns false without throwing.
	writeFileSync(coordPath, "not a sqlite database");
	assert.equal(hasUnretiredSupersededManagedRun(dbPath, coordPath, fac.factory_id), false);

	// 2. Real hot journal on coordination DB -> returns false and leaves journal intact.
	const hotCoordPath = join(run.root, "hot-coord.sqlite");
	const script = `import { DatabaseSync } from "node:sqlite";
		const db = new DatabaseSync(process.argv[1]);
		db.exec("PRAGMA journal_mode = DELETE; PRAGMA user_version = 2; CREATE TABLE checkout_holds(x TEXT);");
		db.exec("BEGIN IMMEDIATE;");
		db.prepare("INSERT INTO checkout_holds VALUES (?)").run("x".repeat(3 * 1024 * 1024));
		process.kill(process.pid, "SIGKILL");`;
	const killed = spawnSync(process.execPath, ["--input-type=module", "-e", script, hotCoordPath]);
	assert.equal(killed.signal, "SIGKILL", killed.stderr?.toString());
	assert.equal(existsSync(`${hotCoordPath}-journal`), true);
	const journalBefore = readFileSync(`${hotCoordPath}-journal`);
	assert.equal(hasUnretiredSupersededManagedRun(dbPath, hotCoordPath, fac.factory_id), false);
	assert.deepEqual(readFileSync(`${hotCoordPath}-journal`), journalBefore);

	// 3. Symlinked coordination path -> propagates guard error as on main.
	const targetCoord = join(run.root, "real-coord-target.sqlite");
	const symlinkCoord = join(run.root, "symlink-coord.sqlite");
	writeFileSync(targetCoord, "");
	symlinkSync(targetCoord, symlinkCoord);
	assert.throws(() => hasUnretiredSupersededManagedRun(dbPath, symlinkCoord, fac.factory_id), /symlink/i);
});

test("canProposeConstraint returns false immediately without waiting 5s when DB has an EXCLUSIVE lock", t => {
	const run = serviceFixture(t);
	const dbPath = join(run.root, "factories.sqlite");
	const ops = factoryOperations(dbPath, run.service);
	const fac = ops({
		action: "publish",
		name: "busy-can-propose",
		draft: {
			project_cwd: run.cwd,
			topology: "graph",
			task: "Busy check",
			agents: [{ persona: "first", node_id: "build", sub_task: "Build" }],
		},
		sessionModel,
	});
	const writer = new DatabaseSync(dbPath);
	try {
		writer.exec("BEGIN EXCLUSIVE; UPDATE factories SET name = name;");
		const start = Date.now();
		assert.equal(ops.canProposeConstraint(fac.factory_id, "run-nonexistent"), false);
		const elapsedMs = Date.now() - start;
		assert.ok(elapsedMs < 1500, `Expected immediate false on busy DB without 5s wait, got ${elapsedMs}ms`);
	} finally {
		try { writer.exec("ROLLBACK"); } catch {}
		writer.close();
	}
});

test("passive inspection never upgrades a v12 database while publication/update keeps its complete transaction", t => {
	const run = serviceFixture(t);
	const dbPath = join(run.root, "factories.sqlite");
	const coordPath = join(run.root, "factory-coordination.sqlite");
	const draft: GenerateRequest = {
		project_cwd: run.cwd,
		topology: "graph",
		task: "Passive no-upgrade & publication tx",
		agents: [{ persona: "first", node_id: "build", sub_task: "Build" }],
	};
	const ops = factoryOperations(dbPath, run.service, { coordinationPath: coordPath });
	const fac = ops({ action: "publish", name: "tx-boundary", draft, sessionModel });

	// Downgrade schema to v12 by dropping factory_deletions and setting user_version = 12.
	{
		const db = new DatabaseSync(dbPath);
		try {
			db.exec("DROP TABLE factory_deletions; PRAGMA user_version = 12;");
		} finally {
			db.close();
		}
	}
	// Passive reads must not upgrade v12 -> v13.
	assert.equal(ops({ action: "list" }).length, 1);
	assert.equal(ops({ action: "inspect", factory_id: fac.factory_id }).factory.current_version, "v1");
	{
		const check = new DatabaseSync(dbPath, { readOnly: true });
		try {
			assert.equal(check.prepare("PRAGMA user_version").get()?.user_version, 12);
		} finally {
			check.close();
		}
	}

	// Fault-injected update rolls back its entire transaction without advancing current_version.
	const faultOps = factoryOperations(dbPath, run.service, {
		coordinationPath: coordPath,
		atCommit: phase => {
			if (phase === "before_commit") throw new Error("injected update commit fault");
		},
	});
	assert.throws(
		() => faultOps({ action: "update", factory_id: fac.factory_id, draft: { ...draft, task: "Updated task" }, sessionModel }),
		/injected update commit fault/,
	);
	const afterFault = ops({ action: "inspect", factory_id: fac.factory_id });
	assert.equal(afterFault.factory.current_version, "v1");
	assert.equal(afterFault.versions.length, 1);
});

test("inspectLaunchEvidence preserves main failed_before_release clearance message", t => {
	const run = serviceFixture(t);
	const dbPath = join(run.root, "factories.sqlite");
	const coordPath = join(run.root, "factory-coordination.sqlite");
	const draft: GenerateRequest = {
		project_cwd: run.cwd,
		topology: "graph",
		task: "Clearance message check",
		agents: [{ persona: "first", node_id: "build", sub_task: "Build" }],
	};
	const ops = factoryOperations(dbPath, run.service, { coordinationPath: coordPath });
	const fac = ops({ action: "publish", name: "clearance-msg", draft, sessionModel });
	const inspected = ops({ action: "inspect", factory_id: fac.factory_id });
	const def = inspected.definition!;
	const evidence = inspectLaunchEvidence({
		factory: { factory_id: fac.factory_id, name: fac.name },
		factoryDbPath: dbPath,
		coordDbPath: coordPath,
		definition: def,
		currentVersion: "v1",
		definitionsByVersion: new Map([["v1", def]]),
		managed: true,
		inputs: [{
			factory_id: fac.factory_id,
			input_id: "in-1",
			reference: "ref-1",
			bound_version: "v1",
			disposition: "launching",
			queue_position: 1,
			brief: "b",
			brief_bytes: 1,
			accepted_at: new Date().toISOString(),
		}],
		attempts: [{
			attempt_id: "att-1",
			factory_id: fac.factory_id,
			input_id: "in-1",
			bound_version: "v1",
			request_id: "factory_run_req_1",
			task_id: "factory_run_1",
			canonical_checkout: run.cwd,
			state: "failed_before_release",
			release_authorized: false,
			release_authorized_at: null,
			error: "failed",
			created_at: new Date().toISOString(),
			updated_at: new Date().toISOString(),
		}],
		factoryHold: {
			factory_id: fac.factory_id,
			attempt_id: "att-1",
			input_id: "in-1",
			request_id: "factory_run_req_1",
			task_id: "factory_run_1",
			state: "failed_before_release",
			held_at: new Date().toISOString(),
			updated_at: new Date().toISOString(),
			record_digest: "0".repeat(64),
		},
		checkoutHold: undefined,
		checkoutManagedRuns: [],
		factoryCheckoutHolds: [],
		managedRuns: [],
		bootstrap: run.service,
	});
	const reason = evidence.attempts[0]?.clearance_eligibility?.reason ?? "";
	assert.match(reason, /to prove non-release for \/factory retry, or exit Pi and run \/factory takeover/);
});

test("facade preserves all expected value/type exports and sync/async return contracts", async t => {
	// Value exports
	assert.equal(typeof factoryOperations, "function");
	assert.equal(typeof createManagerAuthority, "function");
	assert.equal(typeof revokeManagerAuthority, "function");
	assert.equal(typeof formatDeletedFactoryError, "function");
	assert.equal(typeof readFactoryDeletion, "function");
	assert.equal(typeof assertFactoryStoreNotDeleted, "function");
	assert.equal(typeof assertFactoryStoreNotDeletedIgnoringHotJournal, "function");
	assert.equal(typeof inspectLaunchEvidence, "function");
	assert.equal(typeof validateFactoryToken, "function");
	assert.equal(typeof validateSubmissionReference, "function");
	assert.equal(typeof summarizeNodePolicies, "function");
	assert.equal(typeof heldReleasedAttempt, "function");
	assert.equal(typeof defaultFactoryStorePath, "function");
	assert.equal(MAX_BRIEF_BYTES, 16 * 1024);
	assert.equal(MAX_QUEUED_INPUTS, 32);
	assert.equal(MAX_REFERENCE_BYTES, 256);

	// What this verifies: every expected type name is exported in factory/operations.ts's `export type { ... }` facade block.
	// What this does NOT verify: full type shapes at runtime (types are erased under --experimental-strip-types, and the
	// typecheck gate skips *.test.ts while ~20 of these 39 types have no production importer).
	const _typeSanity: [
		SessionBinding?, ManagerAuthority?, DeleteFactoryTarget?, FactoryDeletionInfo?, DeleteFactoryResult?,
		FactoryCancellationTarget?, ClearanceTarget?, ClearanceDecision?, ClearanceRecord?,
		RetirementDiagnostic?, ExhaustionConfirmation?, ConstraintConfirmationTarget?,
		ConstraintConfirmationBinding?, ConstraintConflictTarget?, ConstraintConflictDecision?,
		FactoryRead?, InputDisposition?, FactoryIdentity?, ManagementState?, Factory?,
		RequestsListResult?, ProposalsListResult?, FactoryNodePolicySummary?, FactoryVersionSummary?,
		AttemptSummary?, ClearanceEligibility?, AttentionItem?, AttemptSettlement?, InputReceipt?,
		CapacityView?, HeadStatus?, RuntimeAssumptions?, Inspection?, UpdateResult?, BindingView?,
		LaunchResult?, LaunchCommitBoundary?, FactoryOperationsOptions?, ReleasedFactoryRun?,
	] = [];
	assert.equal(_typeSanity.length, 0);

	const opsSrc = readFileSync(join(repoRoot, "factory", "operations.ts"), "utf8");
	const exportedTypeNames = new Set<string>();
	for (const blockMatch of opsSrc.matchAll(/^export\s+type\s*\{([\s\S]*?)\}\s*;/gm)) {
		for (const item of blockMatch[1]!.split(",")) {
			const trimmed = item.trim();
			if (!trimmed) continue;
			const aliasMatch = /\bas\s+([A-Za-z0-9_]+)$/.exec(trimmed);
			exportedTypeNames.add(aliasMatch ? aliasMatch[1]! : trimmed);
		}
	}
	for (const declMatch of opsSrc.matchAll(/^export\s+(?:type|interface)\s+([A-Za-z0-9_]+)\b/gm)) {
		exportedTypeNames.add(declMatch[1]!);
	}
	const expectedTypeExports = [
		"AttemptSettlement", "AttemptSummary", "AttentionItem", "BindingView", "CapacityView",
		"ClearanceDecision", "ClearanceEligibility", "ClearanceRecord", "ClearanceTarget",
		"ConstraintConfirmationBinding", "ConstraintConfirmationTarget", "ConstraintConflictDecision", "ConstraintConflictTarget",
		"DeleteFactoryResult", "DeleteFactoryTarget", "ExhaustionConfirmation", "Factory",
		"FactoryCancellationTarget", "FactoryDeletionInfo", "FactoryNodePolicySummary", "FactoryOperationsOptions",
		"FactoryRead", "FactoryVersionSummary", "HeadStatus", "FactoryIdentity", "InputDisposition",
		"InputReceipt", "Inspection", "LaunchCommitBoundary", "LaunchResult", "ManagementState",
		"ManagerAuthority", "ProposalsListResult", "ReleasedFactoryRun", "RequestsListResult",
		"RetirementDiagnostic", "RuntimeAssumptions", "SessionBinding", "UpdateResult",
	];
	for (const typeName of expectedTypeExports) {
		assert.ok(exportedTypeNames.has(typeName), `Missing type export "${typeName}" in factory/operations.ts export type block`);
	}

	// Sync vs async return contracts on every dispatched action
	const run = serviceFixture(t);
	const dbPath = join(run.root, "factories.sqlite");
	const coordPath = join(run.root, "factory-coordination.sqlite");
	const ops = factoryOperations(dbPath, run.service, { coordinationPath: coordPath });
	const draft: GenerateRequest = {
		project_cwd: run.cwd,
		topology: "graph",
		task: "Sync async contract test",
		agents: [{ persona: "first", node_id: "build", sub_task: "Build" }],
	};
	const auth = createManagerAuthority({ pi_session_id: "mgr-sync-async" });
	t.after(() => revokeManagerAuthority(auth));

	const assertSync = (label: string, invoke: () => unknown) => {
		const res = invoke();
		assert.equal(res instanceof Promise, false, `${label} must return synchronously, not a Promise`);
		assert.notEqual(typeof (res as { then?: unknown } | null)?.then, "function", `${label} must not return a thenable`);
		return res;
	};
	const assertSyncThrows = (label: string, invoke: () => unknown) => {
		let threw = false;
		let res: unknown;
		try {
			res = invoke();
		} catch (error) {
			if (error instanceof assert.AssertionError) throw error;
			threw = true;
		}
		if (!threw) {
			assert.equal(res instanceof Promise, false, `${label} must throw synchronously, not reject asynchronously`);
			assert.notEqual(typeof (res as { then?: unknown } | null)?.then, "function", `${label} must not return a thenable`);
		}
		assert.equal(threw, true, `${label} was expected to throw synchronously`);
	};
	// Self-check: an async return must fail assertSyncThrows rather than being swallowed.
	assert.throws(() => assertSyncThrows("async-probe", () => Promise.resolve(1)), assert.AssertionError);
	const rejectedProbe = Promise.reject(new Error("x"));
	rejectedProbe.catch(() => {});
	assert.throws(() => assertSyncThrows("async-reject-probe", () => rejectedProbe), assert.AssertionError);
	const assertAsync = async (label: string, invoke: () => unknown) => {
		const res = invoke();
		assert.equal(res instanceof Promise, true, `${label} must return a Promise`);
		await Promise.resolve(res).catch(() => {});
	};

	const fac = assertSync("publish", () => ops({ action: "publish", name: "sync-async", draft, sessionModel })) as Factory;
	assertSync("list", () => ops({ action: "list" }));
	assertSync("identities", () => ops({ action: "identities" }));
	assertSync("inspect", () => ops({ action: "inspect", factory_id: fac.factory_id }));
	assertSync("publication_target", () => ops({ action: "publication_target", factory_id: fac.factory_id }));
	assertSync("binding", () => ops({ action: "binding", factory_id: fac.factory_id, bound_version: "v1" }));
	assertSync("update", () => ops({ action: "update", factory_id: fac.factory_id, draft: { ...draft, task: "Updated" }, sessionModel }));
	assertSync("restore", () => ops({ action: "restore", factory_id: fac.factory_id, from_version: "v1" }));
	assertSync("resume", () => ops({ action: "resume", factory_id: fac.factory_id, authority: auth }));
	assertSync("verify_manager", () => ops({ action: "verify_manager", factory_id: fac.factory_id, authority: auth }));
	assertSync("submit", () => ops({ action: "submit", factory_id: fac.factory_id, reference: "ref-sync", brief: "Brief", authority: auth }));
	assertSync("receipt", () => ops({ action: "receipt", factory_id: fac.factory_id, reference: "ref-sync" }));
	assertSync("requests", () => ops({ action: "requests", factory_id: fac.factory_id }));
	assertSync("proposals", () => ops({ action: "proposals", factory_id: fac.factory_id }));
	assertSync("stop", () => ops({ action: "stop", factory_id: fac.factory_id, authority: auth }));
	assertSyncThrows("respond_request", () => ops({ action: "respond_request", factory_id: fac.factory_id, request_id: "req-missing", response: { kind: "decline" }, authority: auth }));
	assertSyncThrows("redeliver_response", () => ops({ action: "redeliver_response", factory_id: fac.factory_id, request_id: "req-missing", authority: auth }));
	assertSyncThrows("propose_constraint", () => ops({ action: "propose_constraint", factory_id: fac.factory_id, authority: auth, text: "Rule", run_id: "run-none", attempt_id: "att-none", evidence_ref: "result:none" }));
	assertSyncThrows("takeover", () => ops({ action: "takeover", factory_id: fac.factory_id, authority: auth, confirmed_manager_incarnation_id: auth.incarnation_id }));

	await assertAsync("discard", () => ops({ action: "discard", factory_id: fac.factory_id, input_id: "in-none", authority: auth, confirm: async () => false }));
	await assertAsync("delete", () => ops({ action: "delete", factory_id: fac.factory_id, authority: auth, confirm: async () => false }));
	await assertAsync("launch", () => ops({ action: "launch", factory_id: fac.factory_id, authority: auth }));
	await assertAsync("retry_launch", () => ops({ action: "retry_launch", factory_id: fac.factory_id, input_id: "in-none", previous_attempt_id: "att-none", confirmed: true, authority: auth }));
	await assertAsync("cancel_run", () => ops({ action: "cancel_run", factory_id: fac.factory_id, input_id: "in-none", attempt_id: "att-none", task_id: "task-none", authority: auth, confirm: async () => false }));
	await assertAsync("settle_run", () => ops({ action: "settle_run", factory_id: fac.factory_id, authority: auth }));
	await assertAsync("clear_hold", () => ops({ action: "clear_hold", factory_id: fac.factory_id, input_id: "in-none", attempt_id: "att-none", task_id: "task-none", authority: auth, confirm: async () => undefined }));
	await assertAsync("redeliver_handoff", () => ops({ action: "redeliver_handoff", factory_id: fac.factory_id, authority: auth, agent: "build" }));
	await assertAsync("confirm_constraint", () => ops({ action: "confirm_constraint", factory_id: fac.factory_id, proposal_id: "p-none", authority: auth, confirm: async () => false }));
	await assertAsync("reject_constraint", () => ops({ action: "reject_constraint", factory_id: fac.factory_id, proposal_id: "p-none", authority: auth, confirm: async () => false }));
	await assertAsync("retire_constraint", () => ops({ action: "retire_constraint", factory_id: fac.factory_id, constraint_id: "c-none", authority: auth, confirm: async () => false }));
	await assertAsync("resolve_constraint_conflict", () => ops({ action: "resolve_constraint_conflict", factory_id: fac.factory_id, proposal_id: "p-none", authority: auth, confirm: async () => "cancel" }));
});
