import http from "node:http";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import readline from "node:readline";

const beforeDir = process.argv[2];
const afterDir = process.argv[3];
if (!beforeDir || !afterDir) {
	console.error("Usage: node measure-schemas.mjs <beforeDir> <afterDir>");
	process.exit(1);
}

const root = mkdtempSync(join(tmpdir(), "p2-schema-"));
const cwd = join(root, "repo");
mkdirSync(cwd, { recursive: true });

function startFakeProvider() {
	return new Promise((resolve) => {
		let captured = [];
		const server = http.createServer((req, res) => {
			let body = "";
			req.on("data", (c) => (body += c));
			req.on("end", () => {
				try {
					const json = JSON.parse(body);
					captured.push(json);
				} catch {}
				// Return a minimal OpenAI Responses API SSE stream finishing cleanly.
				res.writeHead(200, { "content-type": "text/event-stream" });
				const responseObj = {
					id: "resp_fake",
					object: "response",
					created_at: Math.floor(Date.now() / 1000),
					status: "completed",
					model: "fake-model",
					output: [
						{
							id: "msg_fake",
							type: "message",
							role: "assistant",
							status: "completed",
							content: [{ type: "output_text", text: "OK", annotations: [] }],
						},
					],
					usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
				};
				res.write(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: responseObj })}\n\n`);
				res.end();
			});
		});
		server.listen(0, "127.0.0.1", () => {
			const addr = server.address();
			resolve({ server, port: addr.port, captured, reset: () => { captured.length = 0; } });
		});
	});
}

function summarize(label, payload) {
	const allTools = Array.isArray(payload?.tools) ? payload.tools : [];
	const bootTools = allTools.filter((t) => {
		const name = t?.name ?? t?.function?.name ?? "";
		return name.startsWith("bootstrap_") || name.startsWith("factory_");
	});
	const defs = bootTools.map((t) => {
		const fn = t.function ?? t;
		return { name: fn.name, description: fn.description, parameters: fn.parameters };
	});
	const defChars = JSON.stringify(defs).length;
	const wireChars = JSON.stringify(bootTools).length;
	return {
		label,
		toolNames: defs.map((d) => d.name),
		count: defs.length,
		defChars,
		estTokensDef: Math.ceil(defChars / 4),
		wireChars,
		estTokensWire: Math.ceil(wireChars / 4),
	};
}

async function measureVariant(name, extDir, providerPort, seedOpenRun) {
	const stateDir = join(root, `state-${name}-${seedOpenRun ? "active" : "idle"}`);
	const factoryDir = join(root, `factory-${name}-${seedOpenRun ? "active" : "idle"}`);
	const agentDir = join(root, `agent-${name}-${seedOpenRun ? "active" : "idle"}`);
	const homeDir = join(root, `home-${name}-${seedOpenRun ? "active" : "idle"}`);
	for (const d of [stateDir, factoryDir, agentDir, homeDir]) mkdirSync(d, { recursive: true });

	writeFileSync(join(agentDir, "models.json"), JSON.stringify({
		providers: {
			fake: {
				baseUrl: `http://127.0.0.1:${providerPort}/v1`,
				api: "openai-responses",
				apiKey: "fake-key",
				models: [{ id: "fake-model", name: "Fake", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }],
			},
		},
	}));
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "never" }));

	const extFile = join(extDir, "bootstrap.ts");
	const env = {
		...process.env,
		HOME: homeDir,
		PI_CODING_AGENT_DIR: agentDir,
		PI_BOOTSTRAP_STATE_DIR: stateDir,
		PI_FACTORY_STATE_DIR: factoryDir,
	};
	delete env.HC_TERMINAL_ID;
	delete env.HC_TERMINAL_SOCKET;
	delete env.HC_SCOPE;
	delete env.HERDR_ENV;
	delete env.HERDR_PANE_ID;

	// If seedOpenRun, write a capture extension that activates all 8 tools via a test command before prompting.
	const captureExt = join(root, `capture-${name}-${seedOpenRun ? "active" : "idle"}.ts`);
	const extra = seedOpenRun
		? `pi.on("before_agent_start", async () => { pi.setActiveTools(["bootstrap_generate","bootstrap_status","bootstrap_report","bootstrap_recover","bootstrap_cancel","bootstrap_cleanup","factory_inspect","factory_propose_constraint"]); });`
		: "";
	writeFileSync(captureExt, `
import { writeFileSync } from "node:fs";
export default function (pi) {
  ${extra}
  pi.on("before_provider_request", (event) => {
    writeFileSync(${JSON.stringify(join(root, `payload-${name}-${seedOpenRun ? "active" : "idle"}.json`))}, JSON.stringify(event.payload));
  });
}
`);

	const proc = spawn("pi", [
		"--no-extensions", "--no-skills", "--no-prompt-templates", "--no-mcp",
		"--no-context-files", "--offline", "--no-session", "--no-builtin-tools",
		"--mode", "rpc", "--model", "fake/fake-model",
		"-e", extFile,
		"-e", captureExt,
	], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });

	let stderr = "";
	proc.stderr.on("data", (d) => (stderr += d.toString()));

	const rl = readline.createInterface({ input: proc.stdout });
	await new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`Timeout for ${name} stderr=${stderr}`)), 20000);
		rl.on("line", (line) => {
			try {
				const msg = JSON.parse(line);
				if (msg.type === "agent_end" || (msg.type === "response" && msg.command === "prompt" && msg.success === false)) {
					clearTimeout(timer);
					resolve();
				}
			} catch {}
		});
		proc.on("exit", (code) => {
			clearTimeout(timer);
			if (code !== 0 && code !== null) reject(new Error(`pi exited ${code}: ${stderr}`));
			else resolve();
		});
		proc.stdin.write(JSON.stringify({ id: "p1", type: "prompt", message: "Say OK" }) + "\n");
	});
	proc.kill("SIGTERM");
	rl.close();
}

function describeDir(dir, fallback) {
	try {
		return execFileSync("git", ["-C", dir, "rev-parse", "--short", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch {
		return basename(dir) || fallback;
	}
}

const beforeLabel = describeDir(beforeDir, "before");
const afterLabel = describeDir(afterDir, "after");

const { server, port } = await startFakeProvider();
try {
	const results = [];
	const fs = await import("node:fs");
	for (const [key, label, dir, active] of [
		["before", `BEFORE (${beforeLabel}) idle`, beforeDir, false],
		["before", `BEFORE (${beforeLabel}) active (forced setActiveTools, all 8)`, beforeDir, true],
		["after", `AFTER (${afterLabel}) idle`, afterDir, false],
		["after", `AFTER (${afterLabel}) active (forced setActiveTools, all 8)`, afterDir, true],
	]) {
		await measureVariant(key, dir, port, active);
		const payloadPath = join(root, `payload-${key}-${active ? "active" : "idle"}.json`);
		const payload = JSON.parse(fs.readFileSync(payloadPath, "utf8"));
		results.push(summarize(label, payload));
	}
	console.log(JSON.stringify(results, null, 2));
} finally {
	server.close();
	rmSync(root, { recursive: true, force: true });
}
