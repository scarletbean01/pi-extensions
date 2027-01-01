import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { DatabaseSync } from "node:sqlite";
import { buildFactoryPointerRow, buildFactoryVersionRow, buildStateRow, managerRecordDigest, parseVersionToken, type StoredFactory } from "../bootstrap/factory-records.ts";
import { errorMessage, isRecord } from "../bootstrap/session-store.ts";
import type { GenerateRequest } from "../bootstrap/lifecycle.ts";
import { resolveDelegateAuth } from "../bootstrap/delegate-config.ts";
import { validateDraftShape } from "./draft.ts";
import { describeDefinitionChanges } from "./definition-diff.ts";
import { authorityMatches, priorManagerCanStillRun, requireAuthority, type ManagerAuthority } from "./authority.ts";
import {
	assertFactoryMutable,
	digest,
	ensureCurrentSchema,
	ensureV6Schema,
	hasAcceptedInputs,
	insertInitialControl,
	insertDaemonMember,
	insertApplyPublication,
	loadFactoryVersionCatalog,
	openWritableDb,
	resolveBoundVersion,
	schemaVersion,
	selectDeletion,
	selectManager,
	selectManagerRelease,
	selectPointer,
	selectState,
	summary,
	validateToken,
	verifyEstablishedState,
	wasPublishedByApply,
	type CommitBoundary,
	type Definition,
	type Factory,
	type FactoryBootstrapService,
	type Publish,
	type Restore,
	type SchemaVer,
	type Update,
	type UpdateResult,
} from "./storage.ts";

export interface PublicationContext {
	path: string;
	bootstrap: Pick<FactoryBootstrapService, "prepareDefinition" | "prepareFromDefinition">;
	atCommit?: CommitBoundary;
}

/**
 * A draft that omits `auth` for a Claude delegate resolves to `subscription`, but the same node in the current version may
 * predate the setting and run on `api_key`. Re-publishing it unchanged would silently move its billing, so the author must state the mode.
 */
function assertNoSilentAuthFlip(draft: GenerateRequest, current: Definition, factoryName: string): void {
	const frozenApiKeyNodes = new Map<string, string>();
	for (const entry of current.agents) {
		const delegate = entry.node.kind === "delegate" ? entry.node.delegate : undefined;
		if (delegate?.harness === "claude" && resolveDelegateAuth(delegate) === "api_key" && delegate.auth === undefined) frozenApiKeyNodes.set(entry.node.node_id.toLowerCase(), entry.node.node_id);
	}
	for (const agent of draft.agents) {
		const draftNodeId = (agent.node_id ?? agent.persona ?? agent.name)?.trim();
		const currentNodeId = draftNodeId === undefined ? undefined : frozenApiKeyNodes.get(draftNodeId.toLowerCase());
		const delegate: unknown = agent.delegate;
		if (currentNodeId === undefined || agent.kind !== "delegate" || !isRecord(delegate) || delegate.harness !== "claude" || delegate.auth !== undefined) continue;
		throw new Error(
			`Factory "${factoryName}": node "${currentNodeId}" currently runs on api_key (it was published before Auth mode existed) and omitting auth would resolve to subscription; `
			+ `state auth explicitly in the draft: "api_key" keeps the current billing path, "subscription" changes it`,
		);
	}
}

interface ApplyFacts {
	name: string;
	factoryId?: string;
	checkout: string;
	currentVersion?: string;
	currentDigest?: string;
	nextVersion: string;
	nextDigest: string;
}

export interface ApplyPublication {
	assertConfirmed: (facts: ApplyFacts) => void;
	force: boolean;
	/** Whether a newly created factory starts managed and enrolled in the daemon (default: true). */
	enrollOnCreate?: boolean;
	authority: ManagerAuthority;
	assertAuthority: () => void;
	name: string;
	draft: GenerateRequest;
}

export interface ApplyResult {
	action: "create" | "update" | "no-op";
	factory: Factory;
	version: string;
}

export function publishFactory(ctx: PublicationContext, request: Publish): Factory {
	return publishDraft(ctx, request).factory;
}

export function applyFactory(ctx: PublicationContext, request: ApplyPublication): ApplyResult {
	// No interactive session model: the regular publication resolver requires an explicit model for every Pi agent.
	return publishDraft(ctx, { action: "publish", name: request.name, draft: request.draft }, request);
}

function publishDraft(ctx: PublicationContext, request: Publish, apply?: ApplyPublication): ApplyResult {
	const { path, bootstrap, atCommit } = ctx;
	if (typeof request.name !== "string") throw new Error("Factory name must be a string");
	const name = request.name.trim();
	if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name)) throw new Error("Factory name must be 1–64 letters, digits, dots, dashes or underscores, starting with a letter or digit");
	validateDraftShape(request.draft);
	const prepared = bootstrap.prepareDefinition(request.draft, request.sessionModel);
	const definition = JSON.stringify(prepared);
	const definitionDigest = digest(definition);
	const identity = { factory_id: randomUUID(), name };
	const createFacts = { name, checkout: prepared.project_cwd, nextVersion: "v1", nextDigest: definitionDigest };
	const db = (apply ? openWritableDb(path, false) : undefined) ?? (() => {
		// Do not create a store just to ask for confirmation. Recheck below after acquiring the write lock.
		apply?.assertConfirmed(createFacts);
		return openWritableDb(path, true)!;
	})();
	let inTx = false;
	try {
		db.exec("BEGIN IMMEDIATE");
		inTx = true;
		const schema = schemaVersion(db);
		const existing = schema === 0 ? undefined : db.prepare("SELECT factory_id, name, definition, digest FROM factories WHERE name = ?").get(name) as StoredFactory | undefined;
		const commit = () => {
			atCommit?.("before_commit");
			apply?.assertAuthority();
			try {
				db.exec("COMMIT");
				inTx = false;
				atCommit?.("after_commit");
			} catch (error) {
				const id = existing?.factory_id ?? identity.factory_id;
				const inspect = apply ? `pi-factory status ${id}` : "/factory list";
				throw new Error(`Publication outcome uncertain for "${name}" (${id}); inspect with ${inspect} before retrying: ${error}`);
			}
		};
		if (existing) {
			const deletion = selectDeletion(db, existing.factory_id, schema);
			if (apply && !deletion) {
				const result = applyToExisting(db, existing, schema, apply, definition, createFacts);
				if (result.action !== "no-op") commit();
				return result;
			}
			if (deletion) {
				throw new Error(
					`Factory name "${name}" is reserved by deleted factory "${existing.name}" (${existing.factory_id}), deleted at ${deletion.deleted_at}; deleted factory names cannot be reused.`,
				);
			}
			const currentVersion = schema >= 5 ? selectPointer(db, existing.factory_id)?.current_version ?? "v1" : "v1";
			throw new Error(`Factory "${name}" is already published; its ${currentVersion} is unchanged`);
		}
		apply?.assertConfirmed(createFacts);
		ensureCurrentSchema(db);
		const publisher = apply ? requireAuthority(apply.authority) : undefined;
		const authority = apply?.enrollOnCreate === false ? undefined : publisher;
		db.prepare("INSERT INTO factories (factory_id, name, definition, digest) VALUES (?, ?, ?, ?)").run(identity.factory_id, name, definition, definitionDigest);
		const nowIso = new Date().toISOString();
		insertInitialControl(db, identity.factory_id, nowIso);
		const initialState = buildStateRow(identity.factory_id, authority ? 1 : 0, 0);
		db.prepare("INSERT INTO factory_state (factory_id, established, last_input_position, record_digest) VALUES (?, ?, ?, ?)").run(
			initialState.factory_id,
			initialState.established,
			initialState.last_input_position,
			initialState.record_digest,
		);
		if (authority) {
			const manager = {
				factory_id: identity.factory_id,
				incarnation_id: authority.incarnation_id,
				authority_digest: authority.secret_digest,
				pi_session_id: authority.pi_session_id,
				pi_session_file: authority.pi_session_file,
				pid: authority.pid,
				resumed_at: nowIso,
			};
			db.prepare(
				"INSERT INTO factory_managers (factory_id, incarnation_id, authority_digest, pi_session_id, pi_session_file, pid, resumed_at, record_digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
			).run(manager.factory_id, manager.incarnation_id, manager.authority_digest, manager.pi_session_id, manager.pi_session_file, manager.pid, manager.resumed_at, managerRecordDigest(manager));
			insertDaemonMember(db, identity.factory_id, nowIso);
		}
		{
			const v1 = buildFactoryVersionRow({
				factory_id: identity.factory_id,
				version: "v1",
				version_num: 1,
				definition,
				digest: definitionDigest,
				restored_from_version: null,
				created_at: nowIso,
			});
			db.prepare(
				"INSERT INTO factory_versions (factory_id, version, version_num, definition, digest, restored_from_version, created_at, record_digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
			).run(v1.factory_id, v1.version, v1.version_num, v1.definition, v1.digest, v1.restored_from_version, v1.created_at, v1.record_digest);
			if (apply) insertApplyPublication(db, v1);
			const ptr = buildFactoryPointerRow({
				factory_id: identity.factory_id,
				current_version: "v1",
				current_version_num: 1,
				definition_digest: definitionDigest,
				updated_at: nowIso,
			});
			db.prepare(
				"INSERT INTO factory_pointers (factory_id, current_version, current_version_num, definition_digest, updated_at, record_digest) VALUES (?, ?, ?, ?, ?, ?)",
			).run(ptr.factory_id, ptr.current_version, ptr.current_version_num, ptr.definition_digest, ptr.updated_at, ptr.record_digest);
		}
		commit();
		return { action: "create", factory: summary(identity, authority ? "managed" : "unmanaged"), version: "v1" };
	} finally {
		if (inTx) try { db.exec("ROLLBACK"); } catch { /* already closed or rolled back */ }
		db.close();
	}
}

function applyToExisting(db: DatabaseSync, factory: StoredFactory, schema: SchemaVer, request: ApplyPublication, definition: string, proposed: ApplyFacts): ApplyResult {
	const live = requireAuthority(request.authority);
	const id = factory.factory_id;
	const { manager } = schema >= 2 ? verifyEstablishedState(factory, selectState(db, id), selectManager(db, id), hasAcceptedInputs(db, id)) : { manager: undefined };
	const active = manager && !selectManagerRelease(db, id, manager, schema) ? manager : undefined;
	// Hold the write lock from the ownership check through publication so another session cannot resume in between.
	if (active && !authorityMatches(active, live) && priorManagerCanStillRun(active)) {
		throw new Error(`Cannot apply factory "${factory.name}": managed by a live Pi session (PID ${active.pid}). Hand it back or close that session first.`);
	}
	request.assertAuthority();
	const catalog = loadFactoryVersionCatalog(db, schema, factory, { strictHistory: true });
	const current = catalog.rawByVersion.get(catalog.currentVersion)!;
	const management = active ? "managed" : "unmanaged";
	// Compare JSON values rather than serialization order (for example, reordered output properties).
	const before = JSON.parse(current.definition) as Record<string, unknown>;
	const after = JSON.parse(definition) as Record<string, unknown>;
	if (current.digest === proposed.nextDigest || isDeepStrictEqual(before, after)) {
		return { action: "no-op", factory: summary(factory, management, catalog.currentVersion), version: catalog.currentVersion };
	}
	if (!wasPublishedByApply(db, schema, id, catalog.currentVersion) && !request.force) {
		throw new Error(`Cannot apply factory "${factory.name}": ${catalog.currentVersion} was not published by apply. Use --force to replace manual tuning.\nDefinition differences (current → file):\n${describeDefinitionChanges(before, after)}`);
	}
	assertNoSilentAuthFlip(request.draft, catalog.currentDefinition, factory.name);
	const nextNum = catalog.currentNum + 1;
	request.assertConfirmed({
		...proposed, name: factory.name, factoryId: id, currentVersion: catalog.currentVersion,
		currentDigest: current.digest, nextVersion: `v${nextNum}`,
	});
	ensureCurrentSchema(db);
	const version = appendVersion(db, id, nextNum, definition, proposed.nextDigest, null);
	insertApplyPublication(db, version);
	return { action: "update", factory: summary(factory, management, version.version), version: version.version };
}

function appendVersion(db: DatabaseSync, factoryId: string, nextNum: number, definition: string, definitionDigest: string, restoredFrom: string | null) {
	const nextVersion = `v${nextNum}`;
	const nowIso = new Date().toISOString();
	const row = buildFactoryVersionRow({
		factory_id: factoryId,
		version: nextVersion,
		version_num: nextNum,
		definition,
		digest: definitionDigest,
		restored_from_version: restoredFrom,
		created_at: nowIso,
	});
	db.prepare(
		"INSERT INTO factory_versions (factory_id, version, version_num, definition, digest, restored_from_version, created_at, record_digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
	).run(row.factory_id, row.version, row.version_num, row.definition, row.digest, row.restored_from_version, row.created_at, row.record_digest);
	const ptr = buildFactoryPointerRow({
		factory_id: factoryId,
		current_version: nextVersion,
		current_version_num: nextNum,
		definition_digest: definitionDigest,
		updated_at: nowIso,
	});
	db.prepare(
		"UPDATE factory_pointers SET current_version = ?, current_version_num = ?, definition_digest = ?, updated_at = ?, record_digest = ? WHERE factory_id = ?",
	).run(ptr.current_version, ptr.current_version_num, ptr.definition_digest, ptr.updated_at, ptr.record_digest, ptr.factory_id);
	return row;
}

export function updateOrRestoreFactory(ctx: PublicationContext, request: Update | Restore): UpdateResult {
	const { path, bootstrap, atCommit } = ctx;
	const factoryId = validateToken(request.factory_id, "factory_id");
	const expectedCurrent = request.expected_current_version !== undefined
		? parseVersionToken(request.expected_current_version, "expected_current_version").version
		: undefined;
	const restoreFrom = request.action === "restore" ? parseVersionToken(request.from_version, "from_version").version : undefined;
	// An update resolves a new draft exactly as publication does; a restore reuses a retained payload verbatim and never re-resolves anything.
	let publication: { definition: string; digest: string } | undefined;
	let updateDraft: GenerateRequest | undefined;
	if (request.action === "update") {
		validateDraftShape(request.draft);
		updateDraft = request.draft;
		const definition = JSON.stringify(bootstrap.prepareDefinition(request.draft, request.sessionModel));
		publication = { definition, digest: digest(definition) };
	}
	const db = openWritableDb(path, false);
	if (!db) throw new Error(`Factory not found: ${factoryId}`);
	let inTx = false;
	try {
		db.exec("BEGIN IMMEDIATE");
		inTx = true;
		const { factoryRow } = assertFactoryMutable(db, factoryId);
		const pubSchema = ensureV6Schema(db);
		const { manager: existingManager } = verifyEstablishedState(
			factoryRow,
			selectState(db, factoryId),
			selectManager(db, factoryId),
			hasAcceptedInputs(db, factoryId),
		);
		const existingManagerRelease = existingManager ? selectManagerRelease(db, factoryId, existingManager, pubSchema) : undefined;
		// The manager row cannot change while this write transaction is open, so it is the authority evidence checked here and at commit.
		const assertPublicationAuthority = (gate: string) => {
			if (existingManager && !existingManagerRelease) {
				const live = requireAuthority(request.authority);
				if (!authorityMatches(existingManager, live)) {
					throw new Error(`Management authority mismatch for factory "${factoryRow.name}" (${factoryRow.factory_id}) at ${gate}; only the active managing session can ${request.action}`);
				}
			}
			request.assertAuthority?.();
		};
		assertPublicationAuthority("start");
		const catalog = loadFactoryVersionCatalog(db, 5, factoryRow, { strictHistory: true });
		if (expectedCurrent !== undefined && catalog.currentVersion !== expectedCurrent) {
			throw new Error(
				`Factory "${factoryRow.name}" (${factoryRow.factory_id}) current version changed from ${expectedCurrent} to ${catalog.currentVersion}; inspect before retrying`,
			);
		}
		if (updateDraft) {
			const current = resolveBoundVersion(catalog, factoryRow, catalog.currentVersion);
			if (current.definition) assertNoSilentAuthFlip(updateDraft, current.definition, factoryRow.name);
		}
		if (restoreFrom !== undefined) {
			if (restoreFrom === catalog.currentVersion) {
				throw new Error(`Version ${restoreFrom} is already the current version of "${factoryRow.name}" (${factoryRow.factory_id}); nothing to restore`);
			}
			const source = resolveBoundVersion(catalog, factoryRow, restoreFrom);
			if (!source.definition || !source.raw) {
				throw new Error(source.error ?? `Version "${restoreFrom}" not found for factory "${factoryRow.name}" (${factoryRow.factory_id})`);
			}
			if (!bootstrap.prepareFromDefinition) throw new Error("Live validation of a preserved version is unavailable; restore refused");
			// Same live validation as launch preflight, so an incompatible preserved definition is rejected before anything is written.
			try { bootstrap.prepareFromDefinition(source.definition, { checkHerdrEnv: false }); }
			catch (error) { throw new Error(`Cannot restore ${restoreFrom} of "${factoryRow.name}" (${factoryRow.factory_id}): ${errorMessage(error)}`); }
			publication = { definition: source.raw.definition, digest: source.raw.digest };
		}
		const { definition, digest: definitionDigest } = publication!;
		const { version: nextVersion, created_at: nowIso } = appendVersion(db, factoryId, catalog.currentNum + 1, definition, definitionDigest, restoreFrom ?? null);
		atCommit?.("before_commit");
		assertPublicationAuthority("commit boundary");
		try {
			db.exec("COMMIT");
			inTx = false;
			atCommit?.("after_commit");
		} catch (error) {
			throw new Error(`${request.action === "restore" ? "Restore" : "Update"} outcome uncertain for "${factoryRow.name}" (${factoryRow.factory_id}, target ${nextVersion}); inspect with /factory inspect ${factoryRow.factory_id} before retrying: ${error}`);
		}
		return {
			factory: summary(factoryRow, existingManager ? "managed" : "unmanaged", nextVersion),
			version: nextVersion,
			digest: definitionDigest,
			created_at: nowIso,
			...(restoreFrom !== undefined ? { restored_from_version: restoreFrom } : {}),
		};
	} finally {
		if (inTx) try { db.exec("ROLLBACK"); } catch { /* already closed or rolled back */ }
		db.close();
	}
}
