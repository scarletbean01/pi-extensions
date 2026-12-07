import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { createManagerAuthority, factoryOperations, revokeManagerAuthority } from "../factory/operations.ts";
import { createViewerReader, startViewer } from "../factory/viewer/server.ts";
import { cancelSteeringNoteRecord, claimPendingSteeringNotes, createSteeringNoteRecord } from "./steering.ts";
import type { GenerateRequest } from "./lifecycle.ts";
import { serviceFixture } from "./test-support/chain-fixture.ts";
import { verifyReadOnlyViewer } from "./test-support/factory-viewer-fixture.ts";

const sessionModel = { provider: "test-provider", id: "test-model", thinkingLevel: "medium" as const };

test("Factory viewer exposes bounded steering notes in live, inspect and output while remaining GET-only and read-only", { timeout: 30_000 }, async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const draft: GenerateRequest = {
		project_cwd: f.cwd,
		topology: "graph",
		task: "private-viewer-steering-task",
		agents: [{ node_id: "build", persona: "builder", sub_task: "private-viewer-steering-assignment" }],
	};
	const fac = ops({ action: "publish", name: "viewer-steering", draft, sessionModel });
	const authority = createManagerAuthority({ pi_session_id: "viewer-steering-session" });
	ops({ action: "resume", factory_id: fac.factory_id, authority });
	ops({ action: "submit", factory_id: fac.factory_id, authority, reference: "viewer-steering-ref", brief: "private-viewer-steering-brief" });
	const launched = await ops({ action: "launch", factory_id: fac.factory_id, authority });
	revokeManagerAuthority(authority);

	const entry = launched.manifest.pane_manifest.find(item => item.node_id === "build")!;
	const first = createSteeringNoteRecord({
		sessionDir: launched.manifest.session_dir,
		taskId: launched.task_id,
		runToken: launched.manifest.token,
		nodeId: "build",
		instanceId: entry.instance_id,
		text: `Review the change. <script>alert('viewer-xss')</script> ${f.cwd}/private.ts\nKeep this newline.`,
	});
	const [claimed] = claimPendingSteeringNotes({
		sessionDir: launched.manifest.session_dir,
		taskId: launched.task_id,
		runToken: launched.manifest.token,
		nodeId: "build",
		instanceId: entry.instance_id,
		attemptId: entry.attempt_id!,
		deliveryMode: "startup",
	});
	assert.equal(claimed?.note_id, first.note_id);
	const cancelled = createSteeringNoteRecord({
		sessionDir: launched.manifest.session_dir,
		taskId: launched.task_id,
		runToken: launched.manifest.token,
		nodeId: "build",
		instanceId: entry.instance_id,
		text: "This note is cancelled.",
	});
	cancelSteeringNoteRecord({
		sessionDir: launched.manifest.session_dir,
		taskId: launched.task_id,
		runToken: launched.manifest.token,
		noteId: cancelled.note_id,
	});
	const pending = createSteeringNoteRecord({
		sessionDir: launched.manifest.session_dir,
		taskId: launched.task_id,
		runToken: launched.manifest.token,
		nodeId: "build",
		instanceId: entry.instance_id,
		text: `Pending note for display. ${"x".repeat(500)}`,
	});
	const beforeVersion = ops({ action: "inspect", factory_id: fac.factory_id }).factory.current_version;

	await verifyReadOnlyViewer(
		{ stateDirs: f.root, viewerOptions: { statePath, coordinationPath, env: { PATH: join(f.root, "bin") }, home: f.home } },
		async viewer => {
			const routes = [
				`/api/factories/${fac.factory_id}/live`,
				`/api/factories/${fac.factory_id}/inspect`,
				`/api/factories/${fac.factory_id}/output?node=build`,
			];
			for (const route of routes) {
				const res = await fetch(`${viewer.url}${route}`);
				assert.equal(res.status, 200);
				const body = await res.json() as any;
				assert.equal(body.steering?.evidence, "available", `${route} must carry steering evidence`);
				assert.deepEqual(body.steering.notes.map((note: any) => note.note_id), [first.note_id, cancelled.note_id, pending.note_id]);
				const byId = new Map(body.steering.notes.map((note: any) => [note.note_id, note]));
				assert.equal((byId.get(first.note_id) as any).node_id, "build");
				assert.equal((byId.get(first.note_id) as any).state, "consumed");
				assert.equal((byId.get(first.note_id) as any).attempt_id, entry.attempt_id);
				assert.equal((byId.get(first.note_id) as any).created_at, first.created_at);
				assert.equal((byId.get(cancelled.note_id) as any).state, "cancelled");
				assert.equal((byId.get(pending.note_id) as any).state, "pending");
				assert.ok(Array.from((byId.get(first.note_id) as any).text).length <= 240, "steering display text must be bounded");
				assert.ok(Array.from((byId.get(pending.note_id) as any).text).length <= 240, "long steering display text must be bounded");
				assert.equal(body.steering.notes.map((note: any) => note.text).join(" ").includes(f.cwd), false, "steering text must redact checkout paths");
				assert.equal(JSON.stringify(body).includes("<script>"), true, "API returns plain scrubbed text; UI must render it as text");
				assert.equal(JSON.stringify(body).includes("private-viewer-steering-assignment"), false);
				assert.equal(JSON.stringify(body).includes("private-viewer-steering-brief"), false);
				for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD"]) {
					const denied = await fetch(`${viewer.url}${route}`, { method });
					assert.equal(denied.status, 405, `${method} ${route}`);
					assert.equal(denied.headers.get("allow"), "GET");
				}
			}
		},
	);
	assert.equal(ops({ action: "inspect", factory_id: fac.factory_id }).factory.current_version, beforeVersion, "viewer must not change factory definitions");
});

test("Factory viewer explicitly marks steering unavailable after session-directory removal", { timeout: 30_000 }, async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const fac = ops({
		action: "publish",
		name: "viewer-steering-removed",
		draft: { project_cwd: f.cwd, topology: "graph", task: "removed", agents: [{ node_id: "build", persona: "builder", sub_task: "work" }] },
		sessionModel,
	});
	const authority = createManagerAuthority({ pi_session_id: "viewer-steering-removed" });
	ops({ action: "resume", factory_id: fac.factory_id, authority });
	ops({ action: "submit", factory_id: fac.factory_id, authority, reference: "removed-ref", brief: "brief" });
	await ops({ action: "launch", factory_id: fac.factory_id, authority });
	revokeManagerAuthority(authority);

	await verifyReadOnlyViewer(
		{
			stateDirs: f.root,
			viewerOptions: { statePath, coordinationPath, env: { PATH: join(f.root, "bin") }, home: f.home },
			start: options => startViewer(options, {
				createReader: readerOptions => {
					const reader = createViewerReader(readerOptions);
					return {
						...reader,
						inspectLive(factoryId: string) {
							const inspected = reader.inspectLive(factoryId);
							return {
								...inspected,
								releases: inspected.releases.map(release => ({
									...release,
									manifest: { ...release.manifest, session_dir_removed: true },
								})),
							};
						},
					};
				},
			}),
		},
		async viewer => {
			for (const route of [
				`/api/factories/${fac.factory_id}/live`,
				`/api/factories/${fac.factory_id}/inspect`,
				`/api/factories/${fac.factory_id}/output?node=build`,
			]) {
				const res = await fetch(`${viewer.url}${route}`);
				assert.equal(res.status, 200, route);
				const body = await res.json() as any;
				assert.equal(body.steering?.evidence, "unavailable", route);
				assert.equal(body.steering?.absence, "evidence unavailable", route);
				assert.match(body.steering?.explanation, /session/i, route);
				assert.equal("notes" in body.steering, false, "unavailable must not look like an empty note list");
			}
		},
	);
	await verifyReadOnlyViewer(
		{
			stateDirs: f.root,
			viewerOptions: { statePath, coordinationPath, env: { PATH: join(f.root, "bin") }, home: f.home },
			start: options => startViewer(options, {
				createReader: readerOptions => {
					const reader = createViewerReader(readerOptions);
					return {
						...reader,
						inspectLive(factoryId: string) {
							const inspected = reader.inspectLive(factoryId);
							return {
								...inspected,
								releases: inspected.releases.map(release => ({
									...release,
									manifest: { ...release.manifest, session_dir: join(f.root, "missing-session-dir"), session_dir_removed: false },
								})),
							};
						},
					};
				},
			}),
		},
		async viewer => {
			for (const route of [
				`/api/factories/${fac.factory_id}/live`,
				`/api/factories/${fac.factory_id}/inspect`,
				`/api/factories/${fac.factory_id}/output?node=build`,
			]) {
				const body = await (await fetch(`${viewer.url}${route}`)).json() as any;
				assert.equal(body.steering?.evidence, "unavailable", route);
				assert.equal(body.steering?.absence, "evidence unavailable", route);
				assert.match(body.steering?.explanation, /session/i, route);
				assert.equal("notes" in body.steering, false, route);
			}
		},
	);
});
