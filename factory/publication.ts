import { randomUUID } from "node:crypto";
import { buildFactoryPointerRow, buildFactoryVersionRow, buildStateRow, parseVersionToken, type StoredFactory } from "../bootstrap/factory-records.ts";
import { errorMessage, isRecord } from "../bootstrap/session-store.ts";
import type { GenerateRequest } from "../bootstrap/lifecycle.ts";
import { resolveDelegateAuth } from "../bootstrap/delegate-config.ts";
import { validateDraftShape } from "./draft.ts";
import { authorityMatches, requireAuthority } from "./authority.ts";
import {
	assertFactoryMutable,
	digest,
	ensureCurrentSchema,
	ensureV6Schema,
	hasAcceptedInputs,
	insertInitialControl,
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
	type CommitBoundary,
	type Definition,
	type Factory,
	type FactoryBootstrapService,
	type Publish,
	type Restore,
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

export function publishFactory(ctx: PublicationContext, request: Publish): Factory {
	const { path, bootstrap, atCommit } = ctx;
	if (typeof request.name !== "string") throw new Error("Factory name must be a string");
	const name = request.name.trim();
	if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name)) throw new Error("Factory name must be 1–64 letters, digits, dots, dashes or underscores, starting with a letter or digit");
	validateDraftShape(request.draft);
	const prepared = bootstrap.prepareDefinition(request.draft, request.sessionModel);
	const definition = JSON.stringify(prepared);
	const definitionDigest = digest(definition);
	const identity = { factory_id: randomUUID(), name };
	const db = openWritableDb(path, true)!;
	let inTx = false;
	try {
		db.exec("BEGIN IMMEDIATE");
		inTx = true;
		ensureCurrentSchema(db);
		const existing = db.prepare("SELECT factory_id, name, definition, digest FROM factories WHERE name = ?").get(name) as StoredFactory | undefined;
		if (existing) {
			const deletion = selectDeletion(db, existing.factory_id, schemaVersion(db));
			if (deletion) {
				throw new Error(
					`Factory name "${name}" is reserved by deleted factory "${existing.name}" (${existing.factory_id}), deleted at ${deletion.deleted_at}; deleted factory names cannot be reused.`,
				);
			}
			const currentVersion = selectPointer(db, existing.factory_id)?.current_version ?? "v1";
			throw new Error(`Factory "${name}" is already published; its ${currentVersion} is unchanged`);
		}
		db.prepare("INSERT INTO factories (factory_id, name, definition, digest) VALUES (?, ?, ?, ?)").run(identity.factory_id, name, definition, definitionDigest);
		insertInitialControl(db, identity.factory_id, new Date().toISOString());
		const initialState = buildStateRow(identity.factory_id, 0, 0);
		db.prepare("INSERT INTO factory_state (factory_id, established, last_input_position, record_digest) VALUES (?, ?, ?, ?)").run(
			initialState.factory_id,
			initialState.established,
			initialState.last_input_position,
			initialState.record_digest,
		);
		{
			const nowIso = new Date().toISOString();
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
		atCommit?.("before_commit");
		try {
			db.exec("COMMIT");
			inTx = false;
			atCommit?.("after_commit");
		} catch (error) {
			throw new Error(`Publication outcome uncertain for "${name}" (${identity.factory_id}); inspect with /factory list before retrying: ${error}`);
		}
		return summary(identity);
	} finally {
		if (inTx) try { db.exec("ROLLBACK"); } catch { /* already closed or rolled back */ }
		db.close();
	}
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
		const nextNum = catalog.currentNum + 1;
		const nextVersion = `v${nextNum}`;
		const nowIso = new Date().toISOString();
		const nextRow = buildFactoryVersionRow({
			factory_id: factoryRow.factory_id,
			version: nextVersion,
			version_num: nextNum,
			definition,
			digest: definitionDigest,
			restored_from_version: restoreFrom ?? null,
			created_at: nowIso,
		});
		db.prepare(
			"INSERT INTO factory_versions (factory_id, version, version_num, definition, digest, restored_from_version, created_at, record_digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
		).run(nextRow.factory_id, nextRow.version, nextRow.version_num, nextRow.definition, nextRow.digest, nextRow.restored_from_version, nextRow.created_at, nextRow.record_digest);
		const nextPointer = buildFactoryPointerRow({
			factory_id: factoryRow.factory_id,
			current_version: nextVersion,
			current_version_num: nextNum,
			definition_digest: definitionDigest,
			updated_at: nowIso,
		});
		db.prepare(
			"UPDATE factory_pointers SET current_version = ?, current_version_num = ?, definition_digest = ?, updated_at = ?, record_digest = ? WHERE factory_id = ?",
		).run(nextPointer.current_version, nextPointer.current_version_num, nextPointer.definition_digest, nextPointer.updated_at, nextPointer.record_digest, nextPointer.factory_id);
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
