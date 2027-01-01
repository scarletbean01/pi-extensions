/**
 * Stands in for an agent node's `pi` under the fake `hc`, with no model behind it. A node with intervention
 * choices runs the real worker extension, asks for direction and completes once answered. Any other node
 * only acknowledges readiness and idles, as `serviceFixture` does, so that a test can write what it did.
 */
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { atomicJson, readJson, readyPath, type WorkerConfig } from "../session-store.ts";
import { workerFromConfig } from "./chain-fixture.ts";

const configPath = process.argv[process.argv.indexOf("--bootstrap-worker-config") + 1]!;
const config = readJson<WorkerConfig>(configPath);
// Nothing can kill this node once the fixture is removed, so it leaves with it.
setInterval(() => { if (!existsSync(configPath)) process.exit(); }, 200);
/** What the Coms extension of a real agent registers, and what its worker then acknowledges. */
const identity = {
	name: config.instance_id, pid: process.pid, session_id: `session-${config.instance_id}`,
	endpoint: "/tmp/fake-coms", model: config.expected_model,
};
const registry = join(config.coms_dir, "projects", config.coms_project, "agents");
mkdirSync(registry, { recursive: true });
atomicJson(join(registry, `${config.instance_id}.json`), identity);

if (!config.intervention) {
	atomicJson(readyPath(config.session_dir, config.instance_id), {
		...identity, task_id: config.task_id, token: config.token, instance_id: config.instance_id, steering: 1,
	});
} else {
	const [provider, ...modelId] = config.expected_model.split("/");
	const worker = workerFromConfig({ after() {} } as never, configPath, { model: { provider: provider!, id: modelId.join("/") } });
	try {
		// `start` returns once the launcher releases the node.
		await worker.start();
		await worker.beforeStart();
		const answered = await worker.requestDirection({
			question: "Which API strategy should we follow?",
			reason: "The public contract would change.",
			evidence: ["src/api.ts removes a flag"],
			choices: config.intervention.choices.map(choice => choice.choice_id),
		});
		if (!answered.isError) await worker.complete({ status: "success", summary: "Done", detail: "Done as directed" });
		// The request closes when the run is cancelled; a real agent records that as it ends its turn.
		else if (answered.details?.status === "terminated") await worker.beforeStart();
		else throw new Error(answered.content[0].text);
	} catch (error) {
		atomicJson(join(config.session_dir, `${config.instance_id}.stub-error.json`), String(error instanceof Error ? error.stack : error));
		process.exitCode = 1;
	}
	process.exit();
}
