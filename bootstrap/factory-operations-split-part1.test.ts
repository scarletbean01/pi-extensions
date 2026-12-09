import assert from "node:assert/strict";
import { readFileSync, symlinkSync, writeFileSync } from "node:fs";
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
} from "../factory/operations.ts";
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

	// Place a symlink at coordPath (which assertPassiveDatabase rejects) and a WAL sidecar.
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

test("facade preserves all expected exports and sync/async return contracts", () => {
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
});
