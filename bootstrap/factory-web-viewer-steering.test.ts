import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createManagerAuthority, factoryOperations, revokeManagerAuthority } from "../factory/operations.ts";
import { resolveRunObservations } from "../factory/viewer/attempt-resolution.ts";
import { VIEWER_STEERING_MAX_DIRECTORY_ENTRIES, viewerSteeringForRelease } from "../factory/viewer/steering.ts";
import { createViewerReader, startViewer } from "../factory/viewer/server.ts";
import { cancelSteeringNoteRecord, claimPendingSteeringNotes, createSteeringNoteRecord } from "./steering.ts";
import { atomicJson, completionRecord, readJson, resultPath, type WorkerConfig } from "./session-store.ts";
import type { GenerateRequest } from "./lifecycle.ts";
import { serviceFixture } from "./test-support/chain-fixture.ts";
import { verifyReadOnlyViewer } from "./test-support/factory-viewer-fixture.ts";

const sessionModel = { provider: "test-provider", id: "test-model", thinkingLevel: "medium" as const };

test("Factory viewer caps run-wide and node output steering notes independently", { timeout: 30_000 }, async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const fac = ops({
		action: "publish",
		name: "viewer-steering-cap",
		draft: {
			project_cwd: f.cwd,
			topology: "graph",
			task: "steering-cap",
			agents: [
				{ node_id: "build", persona: "builder", sub_task: "build" },
				{ node_id: "review", persona: "builder", sub_task: "review" },
			],
		},
		sessionModel,
	});
	const authority = createManagerAuthority({ pi_session_id: "steering-cap-session" });
	ops({ action: "resume", factory_id: fac.factory_id, authority });
	ops({ action: "submit", factory_id: fac.factory_id, authority, reference: "steering-cap-ref", brief: "brief" });
	const launched = await ops({ action: "launch", factory_id: fac.factory_id, authority });
	revokeManagerAuthority(authority);
	const entryFor = (nodeId: string) => launched.manifest.pane_manifest.find(entry => entry.node_id === nodeId)!;
	const createFor = (nodeId: string, text: string) => createSteeringNoteRecord({
		sessionDir: launched.manifest.session_dir,
		taskId: launched.task_id,
		runToken: launched.manifest.token,
		nodeId,
		instanceId: entryFor(nodeId).instance_id,
		text,
	});
	const reviewNotes = Array.from({ length: 21 }, (_, i) => createFor("review", `review note ${i + 1}`));
	const buildNotes = Array.from({ length: 21 }, (_, i) => createFor("build", `build note ${i + 1}`));

	await verifyReadOnlyViewer(
		{ stateDirs: f.root, viewerOptions: { statePath, coordinationPath, env: { PATH: join(f.root, "bin") }, home: f.home } },
		async viewer => {
			const response = await fetch(`${viewer.url}/api/factories/${fac.factory_id}/live`);
			assert.equal(response.status, 200);
			const body = await response.json() as any;
			assert.deepEqual(body.steering.notes.map((note: any) => note.note_id), buildNotes.slice(1).map(note => note.note_id));
			assert.equal(body.steering.count, 42);
			assert.equal(body.steering.omitted_count, 22);
			const graphNodes = new Map(body.graph.nodes.map((node: any) => [node.id, node]));
			assert.deepEqual((graphNodes.get("build") as any).steering, { pending_count: 21, consumed_count: 0 });
			assert.deepEqual((graphNodes.get("review") as any).steering, { pending_count: 21, consumed_count: 0 });

			const outputResponse = await fetch(`${viewer.url}/api/factories/${fac.factory_id}/output?node=review`);
			assert.equal(outputResponse.status, 200);
			const outputBody = await outputResponse.json() as any;
			assert.deepEqual(outputBody.steering.notes.map((note: any) => note.note_id), reviewNotes.slice(1).map(note => note.note_id));
			assert.equal(outputBody.steering.count, 21);
			assert.equal(outputBody.steering.omitted_count, 1);
			assert.match(outputBody.steering.explanation ?? "", /1 older steering notes? for this node omitted/i);
		},
	);
});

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
				assert.equal(body.steering.task_id, launched.task_id);
				assert.equal(body.steering.attempt_id, launched.attempt_id);
				assert.deepEqual(body.steering.notes.map((note: any) => note.note_id), [first.note_id, cancelled.note_id, pending.note_id]);
				const byId = new Map(body.steering.notes.map((note: any) => [note.note_id, note]));
				assert.equal((byId.get(first.note_id) as any).node_id, "build");
				assert.equal((byId.get(first.note_id) as any).state, "consumed");
				assert.equal((byId.get(first.note_id) as any).attempt_id, entry.attempt_id);
				assert.equal((byId.get(first.note_id) as any).created_at, first.created_at);
				assert.equal((byId.get(first.note_id) as any).task_id, launched.task_id);
				assert.deepEqual(Object.keys(byId.get(first.note_id) as any).sort(), ["attempt_id", "claimed_at", "created_at", "delivery_mode", "node_id", "note_id", "state", "task_id", "text"]);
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

test("steering projection uses supplied run observations instead of resolving them again", { timeout: 30_000 }, async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const fac = ops({
		action: "publish",
		name: "steering-observations",
		draft: { project_cwd: f.cwd, topology: "graph", task: "observed", agents: [{ node_id: "build", persona: "builder", sub_task: "work" }] },
		sessionModel,
	});
	const authority = createManagerAuthority({ pi_session_id: "steering-observations" });
	ops({ action: "resume", factory_id: fac.factory_id, authority });
	ops({ action: "submit", factory_id: fac.factory_id, authority, reference: "observed-ref", brief: "brief" });
	const launched = await ops({ action: "launch", factory_id: fac.factory_id, authority });
	revokeManagerAuthority(authority);
	createSteeringNoteRecord({
		sessionDir: launched.manifest.session_dir,
		taskId: launched.task_id,
		runToken: launched.manifest.token,
		nodeId: "build",
		instanceId: launched.manifest.pane_manifest[0]!.instance_id,
		text: "Use the supplied observation.",
	});
	const reader = createViewerReader({ statePath, coordinationPath, env: { PATH: join(f.root, "bin") }, home: f.home });
	const { releases } = reader.inspectLive(fac.factory_id);
	assert.equal(releases.length, 1);
	const resolved = resolveRunObservations(fac.factory_id, releases[0]!, reader.blockedPaths);
	const invalidRelease = { ...releases[0]!, definition: { ...releases[0]!.definition, agents: [] } } as any;
	const projection = viewerSteeringForRelease(invalidRelease, reader.blockedPaths, resolved);
	assert.equal(projection.evidence, "available", "valid supplied observations should be used even if re-resolution would fail");
	assert.equal(projection.notes?.[0]?.text, "Use the supplied observation.");
});

test("Factory Inspect preserves its main snapshot when the steering-only inspection fails", { timeout: 30_000 }, async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const fac = ops({
		action: "publish",
		name: "inspect-steering-isolation",
		draft: { project_cwd: f.cwd, topology: "graph", task: "inspect", agents: [{ node_id: "build", persona: "builder", sub_task: "work" }] },
		sessionModel,
	});

	await verifyReadOnlyViewer(
		{
			stateDirs: f.root,
			viewerOptions: { statePath, coordinationPath, env: { PATH: join(f.root, "bin") }, home: f.home },
			start: options => startViewer(options, {
				createReader: readerOptions => {
					const reader = createViewerReader(readerOptions);
					return { ...reader, inspectLive: () => { throw new Error("steering-only inspect failed"); } };
				},
			}),
		},
		async viewer => {
			const response = await fetch(`${viewer.url}/api/factories/${fac.factory_id}/inspect`);
			assert.equal(response.status, 200);
			const body = await response.json() as any;
			assert.equal(body.factory_id, fac.factory_id);
			assert.equal(body.evidence, "available", "primary Inspect evidence must survive the steering lookup failure");
			assert.equal(body.steering?.evidence, "unavailable");
			assert.match(body.steering?.explanation, /steering/i);
		},
	);
});

test("Factory viewer keeps steering notes for the latest settled historical run", { timeout: 30_000 }, async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const fac = ops({
		action: "publish",
		name: "viewer-steering-settled",
		draft: { project_cwd: f.cwd, topology: "graph", task: "settled-with-notes", agents: [{ node_id: "build", persona: "builder", sub_task: "work" }] },
		sessionModel,
	});
	const authority = createManagerAuthority({ pi_session_id: "viewer-steering-settled" });
	ops({ action: "resume", factory_id: fac.factory_id, authority });
	ops({ action: "submit", factory_id: fac.factory_id, authority, reference: "settled-ref", brief: "brief" });
	const launched = await ops({ action: "launch", factory_id: fac.factory_id, authority });
	const entry = launched.manifest.pane_manifest[0]!;
	const note = createSteeringNoteRecord({
		sessionDir: launched.manifest.session_dir,
		taskId: launched.task_id,
		runToken: launched.manifest.token,
		nodeId: "build",
		instanceId: entry.instance_id,
		text: "Retain this settled-run note.",
	});
	claimPendingSteeringNotes({
		sessionDir: launched.manifest.session_dir,
		taskId: launched.task_id,
		runToken: launched.manifest.token,
		nodeId: "build",
		instanceId: entry.instance_id,
		attemptId: entry.attempt_id!,
		deliveryMode: "startup",
	});
	const config = readJson<WorkerConfig>(join(launched.manifest.session_dir, `${entry.instance_id}.config.json`));
	atomicJson(
		resultPath(launched.manifest.session_dir, entry.instance_id),
		completionRecord(config, { agent_name: entry.persona_name, node_id: "build", status: "success", summary: "Done" }, "not_required", "2026-01-01T00:00:01.000Z"),
	);
	const settled = await ops({ action: "settle_run", factory_id: fac.factory_id, authority });
	assert.equal(settled.settled, true, settled.reason);
	revokeManagerAuthority(authority);

	await verifyReadOnlyViewer(
		{ stateDirs: f.root, viewerOptions: { statePath, coordinationPath, env: { PATH: join(f.root, "bin"), PI_BOOTSTRAP_STATE_DIR: f.stateDir }, home: f.home } },
		async viewer => {
			const response = await fetch(`${viewer.url}/api/factories/${fac.factory_id}/live`);
			assert.equal(response.status, 200);
			const body = await response.json() as any;
			assert.equal(body.state, "ended");
			assert.equal(body.steering?.evidence, "available", JSON.stringify(body.steering));
			assert.equal(body.steering?.task_id, launched.task_id);
			assert.equal(body.steering?.attempt_id, launched.attempt_id);
			assert.equal(body.steering.notes[0]?.note_id, note.note_id);
			assert.equal(body.steering.notes[0]?.state, "consumed");
		},
	);
});

test("Factory viewer fails soft when a steering record is corrupt", { timeout: 30_000 }, async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const fac = ops({
		action: "publish",
		name: "viewer-steering-corrupt",
		draft: { project_cwd: f.cwd, topology: "graph", task: "corrupt-note", agents: [{ node_id: "build", persona: "builder", sub_task: "work" }] },
		sessionModel,
	});
	const authority = createManagerAuthority({ pi_session_id: "viewer-steering-corrupt" });
	ops({ action: "resume", factory_id: fac.factory_id, authority });
	ops({ action: "submit", factory_id: fac.factory_id, authority, reference: "corrupt-ref", brief: "brief" });
	const launched = await ops({ action: "launch", factory_id: fac.factory_id, authority });
	revokeManagerAuthority(authority);
	const note = createSteeringNoteRecord({
		sessionDir: launched.manifest.session_dir,
		taskId: launched.task_id,
		runToken: launched.manifest.token,
		nodeId: "build",
		instanceId: launched.manifest.pane_manifest[0]!.instance_id,
		text: "This record will be corrupted.",
	});
	writeFileSync(join(launched.manifest.session_dir, "steering", `${note.note_id}.note.json`), "{not-json", { mode: 0o600 });

	await verifyReadOnlyViewer(
		{ stateDirs: f.root, viewerOptions: { statePath, coordinationPath, env: { PATH: join(f.root, "bin") }, home: f.home } },
		async viewer => {
			const response = await fetch(`${viewer.url}/api/factories/${fac.factory_id}/live`);
			assert.equal(response.status, 200);
			const body = await response.json() as any;
			assert.equal(body.state, "running", "corrupt steering evidence must not blank the live run view");
			assert.equal(body.steering?.evidence, "unavailable");
			assert.equal(body.steering?.absence, "evidence unavailable");
			assert.match(body.steering?.explanation, /damaged|verified/i);
			assert.equal("notes" in body.steering, false);
		},
	);
});

test("Factory viewer fails soft when the steering directory exceeds its entry cap", { timeout: 30_000 }, async t => {
	const f = serviceFixture(t, ["builder"]);
	const statePath = join(f.root, "factories.sqlite");
	const coordinationPath = join(f.root, "factory-coordination.sqlite");
	const ops = factoryOperations(statePath, f.service, { coordinationPath });
	const fac = ops({
		action: "publish",
		name: "viewer-steering-entry-cap",
		draft: { project_cwd: f.cwd, topology: "graph", task: "entry-cap", agents: [{ node_id: "build", persona: "builder", sub_task: "work" }] },
		sessionModel,
	});
	const authority = createManagerAuthority({ pi_session_id: "viewer-steering-entry-cap" });
	ops({ action: "resume", factory_id: fac.factory_id, authority });
	ops({ action: "submit", factory_id: fac.factory_id, authority, reference: "entry-cap-ref", brief: "brief" });
	const launched = await ops({ action: "launch", factory_id: fac.factory_id, authority });
	revokeManagerAuthority(authority);
	const note = createSteeringNoteRecord({
		sessionDir: launched.manifest.session_dir,
		taskId: launched.task_id,
		runToken: launched.manifest.token,
		nodeId: "build",
		instanceId: launched.manifest.pane_manifest[0]!.instance_id,
		text: "Baseline note.",
	});
	for (let i = 0; i < 199; i++) {
		const noteId = `extra-${i}`;
		writeFileSync(
			join(launched.manifest.session_dir, "steering", `${noteId}.note.json`),
			JSON.stringify({ ...note, note_id: noteId, seq: i + 2 }),
			{ mode: 0o600 },
		);
		writeFileSync(
			join(launched.manifest.session_dir, "steering", `${noteId}.claim.json`),
			JSON.stringify({
				version: 1,
				note_id: noteId,
				task_id: launched.task_id,
				run_token: launched.manifest.token,
				node_id: "build",
				instance_id: launched.manifest.pane_manifest[0]!.instance_id,
				attempt_id: launched.manifest.pane_manifest[0]!.attempt_id,
				claimed_at: new Date().toISOString(),
				delivery_mode: "startup",
			}),
			{ mode: 0o600 },
		);
	}

	await verifyReadOnlyViewer(
		{ stateDirs: f.root, viewerOptions: { statePath, coordinationPath, env: { PATH: join(f.root, "bin") }, home: f.home } },
		async viewer => {
			const withinCap = await (await fetch(`${viewer.url}/api/factories/${fac.factory_id}/live`)).json() as any;
			assert.equal(withinCap.steering?.evidence, "available", "200 notes with claims must fit inside the viewer scan limit");
			assert.equal(withinCap.steering?.count, 200);
		},
	);

	for (let i = 199; i < VIEWER_STEERING_MAX_DIRECTORY_ENTRIES; i++) {
		const noteId = `extra-${i}`;
		writeFileSync(
			join(launched.manifest.session_dir, "steering", `${noteId}.note.json`),
			JSON.stringify({ ...note, note_id: noteId, seq: i + 2 }),
			{ mode: 0o600 },
		);
	}

	await verifyReadOnlyViewer(
		{ stateDirs: f.root, viewerOptions: { statePath, coordinationPath, env: { PATH: join(f.root, "bin") }, home: f.home } },
		async viewer => {
			const response = await fetch(`${viewer.url}/api/factories/${fac.factory_id}/live`);
			assert.equal(response.status, 200);
			const body = await response.json() as any;
			assert.equal(body.state, "running");
			assert.equal(body.steering?.evidence, "unavailable");
			assert.equal(body.steering?.absence, "evidence unavailable");
			assert.match(body.steering?.explanation ?? "", /too many records/i);
			assert.equal("notes" in body.steering, false, "an over-cap directory must not return a partial note list");
		},
	);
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
