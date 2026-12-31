import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createManagerAuthority, factoryOperations } from "../factory/operations.ts";
import { createFactoryQueueScheduler } from "../factory/scheduler.ts";
import { serviceFixture, workerFromConfig } from "./test-support/chain-fixture.ts";

function fixture(t: test.TestContext) {
	const { service, cwd, root, configs } = serviceFixture(t, ["builder"]);
	const dbPath = join(root, "factories.sqlite");
	const coordinationPath = join(root, "coord.sqlite");
	const factory = factoryOperations(dbPath, service, { coordinationPath });
	const { factory_id: factoryId } = factory({ action: "publish", name: "scheduler", draft: {
		topology: "chain", task: "FIFO", project_cwd: cwd, agents: [{ name: "builder", sub_task: "Build" }],
	}, sessionModel: { provider: "test-provider", id: "test-model", thinkingLevel: "medium" } });
	const authority = createManagerAuthority();
	const target = { factory_id: factoryId, authority };
	const resume = () => factory({ action: "resume", ...target });
	const inspect = () => factory({ action: "inspect", factory_id: factoryId });
	const submit = (reference: string) => factory({ action: "submit", ...target, reference, brief: reference });
	const finish = async () => {
		const cfg = configs.at(-1)!;
		const worker = workerFromConfig(t, join(cfg.session_dir, `${cfg.instance_id}.config.json`), { model: { provider: "test-provider", id: "test-model" } });
		await worker.start();
		await worker.beforeStart();
		await worker.complete({ status: "success", summary: "Finished", detail: "Ready for the next input" });
	};
	return { factory, factoryId, authority, target, resume, inspect, submit, finish, dbPath, coordinationPath };
}

test("the real scheduler dispatches the waiting FIFO head only after resume and proven settlement, closing tabs after settlement", async t => {
	const f = fixture(t);
	const attempted: Array<string | undefined> = [];
	const launched: string[] = [];
	const observedFactory = new Proxy(f.factory, { apply(operation, receiver, args) {
		if (args[0].action === "launch") attempted.push(args[0].input_id);
		return Reflect.apply(operation, receiver, args);
	} });
	const scheduler = createFactoryQueueScheduler({ factory: observedFactory, factoryId: f.factoryId, authority: f.authority, onLaunch: result => { launched.push(result.input_id); } });
	await scheduler.advance();
	f.resume();
	const discarded = f.submit("discarded");
	await f.factory({ action: "discard", ...f.target, input_id: discarded.input_id, confirm: async () => true });
	const first = f.submit("first");
	const second = f.submit("second");
	f.factory({ action: "stop", ...f.target });
	await scheduler.advance();
	assert.deepEqual(attempted, []);
	f.resume();
	const tick = scheduler.advance();
	assert.equal(scheduler.advance(), tick, "overlapping ticks share the same in-flight advance");
	await tick;
	assert.deepEqual(launched, [first.input_id]);
	assert.equal(f.inspect().head_status.input_id, second.input_id);
	assert.equal(f.inspect().head_status.blocking_kind, "factory_held");
	await scheduler.advance();
	assert.deepEqual(attempted, [first.input_id], "a held slot is not a launch attempt");
	await f.finish();
	const paths = [f.dbPath, f.coordinationPath];
	const before = paths.map(path => readFileSync(path));
	const settled = f.inspect();
	assert.equal(settled.attempts[0].settlement?.execution_settlement.state, "settled");
	assert.notEqual(settled.attempts[0].settlement?.resource_closure.state, "closed");
	assert.equal(settled.capacity.factory_slot, "held", "ordinary inspection never settles");
	assert.deepEqual(paths.map(path => readFileSync(path)), before, "inspection leaves both databases byte-for-byte unchanged");
	await scheduler.advance();
	assert.deepEqual(launched, [first.input_id, second.input_id]);
	assert.equal(f.inspect().queue.find(input => input.input_id === first.input_id)?.disposition, "settled");
	await f.finish();
	await scheduler.advance();
	await scheduler.advance();
	assert.equal(f.inspect().head_status.blocking_kind, "empty");
	assert.deepEqual(attempted, launched, "settled and discarded receipts never trigger launches");
});

test("if the observed head is discarded before dispatch, the scheduler reports the failure instead of launching its replacement", async t => {
	const f = fixture(t);
	f.resume();
	const first = f.submit("first");
	const second = f.submit("second");
	const racingFactory = new Proxy(f.factory, { apply(operation, receiver, args) {
		if (args[0].action !== "launch" || args[0].input_id !== first.input_id) return Reflect.apply(operation, receiver, args);
		return f.factory({ action: "discard", ...f.target, input_id: first.input_id, confirm: async () => true })
			.then(() => Reflect.apply(operation, receiver, args));
	} });
	const scheduler = createFactoryQueueScheduler({ factory: racingFactory, factoryId: f.factoryId, authority: f.authority });
	await assert.rejects(scheduler.advance(), /FIFO head changed before launch/);
	assert.equal(f.inspect().attempts.length, 0);
	await scheduler.advance();
	assert.equal(f.inspect().attempts[0].input_id, second.input_id);
});

test("scheduler reports phase=launch only when launch fails with no new released or held attempt", async () => {
	const baseInspect = (overrides: Record<string, unknown> = {}) => ({
		deleted: false,
		factory: { management: "managed" },
		attempts: [],
		uncertainty: [],
		capacity: { blocking_hold: undefined },
		head_status: { eligible: true, input_id: "in-1" },
		...overrides,
	});
	const runCase = async (scenario: {
		inspections: Array<Record<string, unknown> | Error>;
		onAction: (action: string) => unknown;
	}) => {
		let idx = 0;
		const seen: Array<{ error: unknown; phase: string; recordedAttempt: boolean }> = [];
		const fakeFactory = ((req: { action: string }) => {
			if (req.action === "inspect") {
				const next = scenario.inspections[Math.min(idx++, scenario.inspections.length - 1)]!;
				if (next instanceof Error) throw next;
				return next;
			}
			return scenario.onAction(req.action);
		}) as unknown as Parameters<typeof createFactoryQueueScheduler>[0]["factory"];
		const scheduler = createFactoryQueueScheduler({
			factory: fakeFactory,
			factoryId: "fac-1",
			authority: {} as Parameters<typeof createFactoryQueueScheduler>[0]["authority"],
			onAdvanceError: (error, info) => { seen.push({ error, ...info }); },
		});
		await assert.rejects(() => scheduler.advance());
		assert.equal(seen.length, 1);
		return { phase: seen[0]!.phase, recordedAttempt: seen[0]!.recordedAttempt };
	};

	// Pre-reservation launch error: phase=launch, recordedAttempt=false
	assert.deepEqual(await runCase({
		inspections: [baseInspect(), baseInspect()],
		onAction: () => { throw new Error("preflight boom"); },
	}), { phase: "launch", recordedAttempt: false });

	// Launch failure recorded as proven_not_released: recordedAttempt=true
	assert.deepEqual(await runCase({
		inspections: [
			baseInspect(),
			baseInspect({
				attempts: [{ attempt_id: "att-1", input_id: "in-1", historical: false, release_authorized: false, state: "proven_not_released" }],
				capacity: { blocking_hold: { attempt_id: "att-1", input_id: "in-1" } },
			}),
		],
		onAction: () => { throw new Error("hc run boom"); },
	}), { phase: "launch", recordedAttempt: true });

	// Post-release launch failure: never claim launch could not start
	assert.deepEqual(await runCase({
		inspections: [
			baseInspect(),
			baseInspect({
				attempts: [{ attempt_id: "att-2", input_id: "in-1", historical: false, release_authorized: true, state: "released" }],
				capacity: { blocking_hold: { attempt_id: "att-2", input_id: "in-1" } },
			}),
		],
		onAction: () => { throw new Error("post-release boom"); },
	}), { phase: "advance", recordedAttempt: false });

	// Launch error when post-failure inspect throws: fail safe to phase=advance
	assert.deepEqual(await runCase({
		inspections: [baseInspect(), new Error("inspect unavailable")],
		onAction: () => { throw new Error("launch boom"); },
	}), { phase: "advance", recordedAttempt: false });

	// Running-run advance_run error: phase=advance
	assert.deepEqual(await runCase({
		inspections: [
			baseInspect({
				attempts: [{ attempt_id: "att-live", input_id: "in-0", historical: false, release_authorized: true, state: "released", settlement: { execution_settlement: { state: "running" }, resource_closure: { state: "open" } } }],
				capacity: { blocking_hold: { attempt_id: "att-live", input_id: "in-0" } },
				head_status: { eligible: false },
			}),
		],
		onAction: action => {
			if (action === "advance_run") throw new Error("ENOENT on checkout");
			throw new Error(`unexpected ${action}`);
		},
	}), { phase: "advance", recordedAttempt: false });
});
