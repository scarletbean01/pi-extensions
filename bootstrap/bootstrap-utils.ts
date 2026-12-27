/**
 * Bootstrap utils — Helpers for persona discovery, frontmatter parsing,
 * session directory setup, and extension path resolution.
 *
 * This is a utility module, NOT a Pi extension. It has no default export
 * and does not register tools. All exports are named.
 *
 * Extension to AgentDef:
 *   - extensions?: string[]   parsed from the `extensions:` CSV frontmatter field
 *   - color?: string          parsed from the `color:` frontmatter field
 * Bootstrap loads the declared (and common) extensions into each launched child.
 */

import { spawnSync } from "node:child_process";
import { accessSync, closeSync, constants, readdirSync, readFileSync, existsSync, fsyncSync, globSync, mkdirSync, openSync, lstatSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, extname, isAbsolute, join, matchesGlob, normalize, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { createHash, randomUUID } from "node:crypto";

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Parsed representation of an agent persona markdown file.
 */
export interface AgentDef {
	name: string;
	description: string;
	/** Raw CSV from `tools:`; empty means no tool restriction. */
	tools: string;
	/** Markdown body of the agent file, with frontmatter stripped. */
	systemPrompt: string;
	/** Absolute path to the source .md file. */
	file: string;
	/** Discovery source label, ".pi" or "~/.pi". */
	source?: string;
	/** Raw frontmatter value for `model:` — alias (e.g. "opus") or provider/id. */
	model?: string;
	/** Raw frontmatter value for `models:` — comma-separated model ladder rungs. */
	models?: string;
	/** Raw frontmatter value for `thinking:`. */
	thinking?: string;
	/** Additional extension names or paths from CSV frontmatter. */
	extensions?: string[];
	/** Allowed skill names. Omitted advertises none (`--no-skills`) unless `inherit_skills` opts in. */
	allowedSkills?: string[];
	/** Opt-in escape hatch to keep every ambient Pi skill when `skills:` is omitted (`--no-skills` omitted when true). */
	inherit_skills?: boolean;
	/** Opt-in escape hatch to inherit ambient Pi extensions (`--no-extensions` omitted when true). */
	inherit_extensions?: boolean;
	/** Opt-in escape hatch to inherit ambient Pi MCP servers (`--no-mcp` omitted when true). */
	inherit_mcp?: boolean;
	/** Opt-out toggle for Pi's automatic repository context-file loading (`--no-context-files` added when false). */
	context_files?: boolean;
	/** Validation errors deferred until planning so `scanAgents` does not silently hide malformed personas. */
	frontmatterErrors?: Record<string, string>;
	/** SHA-256 digest of the raw persona file content captured when loaded. */
	contentSha256?: string;
	/** NEW: optional hex color string for coms identity. */
	color?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Frontmatter parsing
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Split a markdown document into its YAML-style frontmatter fields and body.
 *
 * The parser is intentionally minimal: scalar `key: value` lines only. It does
 * NOT support YAML lists or nesting — the agent frontmatter is
 * designed to be flat. CSV values such as `tools:`, `extensions:` and
 * `skills:` are kept as strings and split by callers.
 * CRLF is normalized and matching enclosing scalar quotes are stripped.
 *
 * If the document has no frontmatter delimiters, the entire input is
 * returned as `body` with empty `fields`.
 */
export function parseFrontmatter(raw: string): { fields: Record<string, string>; body: string; duplicateKeys?: Set<string> } {
	raw = raw.replace(/\r\n/g, "\n");
	const match = raw.match(/^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)([\s\S]*)$/);
	if (!match) return { fields: {}, body: raw };
	const fields: Record<string, string> = {};
	const duplicateKeys = new Set<string>();
	for (const line of match[1].split("\n")) {
		const idx = line.indexOf(":");
		if (idx > 0) {
			const key = line.slice(0, idx).trim();
			let value = line.slice(idx + 1).trim();
			if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) {
				value = value.slice(1, -1);
			}
			if (Object.hasOwn(fields, key)) duplicateKeys.add(key);
			fields[key] = value;
		}
	}
	return { fields, body: match[2].trim(), ...(duplicateKeys.size > 0 ? { duplicateKeys } : {}) };
}

// ─────────────────────────────────────────────────────────────────────────────
// Agent file scanning
// ─────────────────────────────────────────────────────────────────────────────

export function parseToolList(tools: string): string[] {
	return tools.split(",").map(tool => tool.trim()).filter(Boolean);
}

/**
 * Parse a single agent .md file. Returns null on I/O errors.
 * Missing or empty names fall back to the filename without `.md`.
 */
export function parseAgentFile(filePath: string): AgentDef | null {
	try {
		const raw = readFileSync(filePath, "utf-8");
		const { fields: frontmatter, body, duplicateKeys } = parseFrontmatter(raw);
		const resolvedPath = resolve(filePath);
		const frontmatterErrors: Record<string, string> = {};
		const parseBooleanField = (key: "inherit_extensions" | "inherit_mcp" | "inherit_skills" | "context_files"): boolean | undefined => {
			if (duplicateKeys?.has(key)) {
				frontmatterErrors[key] = `${resolvedPath} ("${key}"): duplicate frontmatter key is not allowed.`;
				return undefined;
			}
			const val = frontmatter[key];
			if (val === undefined) return undefined;
			const normalized = val.trim().toLowerCase();
			if (normalized === "true") return true;
			if (normalized === "false") return false;
			frontmatterErrors[key] = `${resolvedPath} ("${key}"): expected "true" or "false", got ${JSON.stringify(val)}.`;
			return undefined;
		};
		const inheritExtensions = parseBooleanField("inherit_extensions");
		const inheritMcp = parseBooleanField("inherit_mcp");
		const inheritSkills = parseBooleanField("inherit_skills");
		const contextFiles = parseBooleanField("context_files");
		if (duplicateKeys?.has("models")) {
			frontmatterErrors.models = `${resolvedPath} ("models"): duplicate frontmatter key is not allowed.`;
		} else if (Object.hasOwn(frontmatter, "model") && Object.hasOwn(frontmatter, "models")) {
			frontmatterErrors.models = `${resolvedPath} ("model", "models"): cannot declare both \`model:\` and \`models:\` (entry: ${JSON.stringify(frontmatter.models || "(empty)")}); remove one of them.`;
		}

		const agentDef: AgentDef = {
			name: frontmatter.name || basename(filePath, ".md"),
			description: frontmatter.description || "",
			tools: frontmatter.tools || "",
			systemPrompt: body.trim(),
			file: resolvedPath,
			model: frontmatter.model || undefined,
			...(frontmatter.models !== undefined ? { models: frontmatter.models } : {}),
			...(frontmatter.thinking !== undefined ? { thinking: frontmatter.thinking } : {}),
			color: frontmatter.color || undefined,
			extensions: frontmatter.extensions
				? frontmatter.extensions.split(",").map(s => s.trim()).filter(Boolean)
				: undefined,
			...(frontmatter.skills !== undefined
				? { allowedSkills: frontmatter.skills.split(",").map(s => s.trim()).filter(Boolean) }
				: {}),
			...(inheritExtensions !== undefined ? { inherit_extensions: inheritExtensions } : {}),
			...(inheritMcp !== undefined ? { inherit_mcp: inheritMcp } : {}),
			...(inheritSkills !== undefined ? { inherit_skills: inheritSkills } : {}),
			...(contextFiles !== undefined ? { context_files: contextFiles } : {}),
			...(Object.keys(frontmatterErrors).length > 0 ? { frontmatterErrors } : {}),
			contentSha256: createHash("sha256").update(raw, "utf8").digest("hex"),
		};
		return agentDef;
	} catch {
		return null;
	}
}

/**
 * Discover personas in deterministic precedence order, first lowercase name wins.
 * Project: .pi/agents. Global: `<Pi agent directory>/agents`, where the Pi agent directory is
 * PI_CODING_AGENT_DIR when set and ~/.pi/agent otherwise.
 * Filenames within each directory are sorted by code unit, independent of locale.
 */
export function piAgentDir(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
	return env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent");
}

export function scanAgents(cwd: string, agentDir: string = piAgentDir()): AgentDef[] {
	const dirs: [string, string][] = [
		[join(cwd, ".pi", "agents"), ".pi"],
		[join(agentDir, "agents"), "~/.pi"],
	];

	const agents: AgentDef[] = [];
	const seen = new Set<string>();
	for (const [dir, source] of dirs) {
		try {
			for (const file of readdirSync(dir).sort()) {
				if (!file.endsWith(".md")) continue;
				const def = parseAgentFile(resolve(dir, file));
				if (def && !seen.has(def.name.toLowerCase())) {
					seen.add(def.name.toLowerCase());
					agents.push({ ...def, source });
				}
			}
		} catch {
			// Directory missing or unreadable — skip silently.
		}
	}
	return agents;
}

// ─────────────────────────────────────────────────────────────────────────────
// teams.yaml
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Minimal line-by-line parser for a teams.yaml file of the form:
 *
 *   team-alpha:
 *     - agent1
 *     - agent2
 *   team-beta:
 *     - agent3
 *
 * Returns a flat { teamName: [agentName, ...] } map. Lines that don't match
 * either pattern are ignored (so comments and blank lines are tolerated).
 */
export function parseTeamsYaml(raw: string): Record<string, string[]> {
	const teams: Record<string, string[]> = {};
	let current: string | null = null;
	for (const line of raw.split("\n")) {
		const teamMatch = line.match(/^(\S[^:]*):$/);
		if (teamMatch) {
			current = teamMatch[1].trim();
			teams[current] = [];
			continue;
		}
		const itemMatch = line.match(/^\s+-\s+(.+)$/);
		if (itemMatch && current) {
			teams[current].push(itemMatch[1].trim());
		}
	}
	return teams;
}

/**
 * Load `.pi/agents/teams.yaml` from the project root. Returns an empty object
 * if the file is missing or unreadable.
 */
export function loadTeamsYaml(cwd: string): Record<string, string[]> {
	const teamsPath = join(cwd, ".pi", "agents", "teams.yaml");
	if (!existsSync(teamsPath)) return {};
	try {
		return parseTeamsYaml(readFileSync(teamsPath, "utf-8"));
	} catch {
		return {};
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// Task IDs and session directories
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Build a human-readable task id: a slug (max 40 chars) plus a random UUID.
 * The random suffix avoids collisions for simultaneous boots of the same task.
 */
export function generateTaskId(task: string): string {
	const slug = task
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40)
		.replace(/-+$/g, "") || "task";
	return `${slug}-${randomUUID()}`;
}

/** Task IDs must be a single, nonempty path component on POSIX and Windows. */
function isValidTaskId(taskId: string): boolean {
	return typeof taskId === "string" && taskId.length > 0 && taskId.trim() === taskId
		&& taskId !== "." && taskId !== ".." && !/[/\\:\x00-\x1f\x7f]/.test(taskId);
}

/** lstat deliberately rejects symlinks, including dangling ones. */
function isRealDirectory(dir: string): boolean {
	try {
		return lstatSync(dir).isDirectory();
	} catch {
		return false;
	}
}

/**
 * Create `.pi/agent-sessions/<taskId>/` and return its absolute path.
 * Idempotent for real directories; rejects unsafe IDs, files, and symlinks.
 * Check each managed parent before creating anything beneath it.
 */
export function ensureSessionDir(cwd: string, taskId: string, durable = false): string {
	if (!isValidTaskId(taskId)) throw new Error(`Invalid task ID: ${JSON.stringify(taskId)}`);
	const configDir = resolve(cwd, ".pi");
	const sessionsRoot = join(configDir, "agent-sessions");
	const sessionDir = join(sessionsRoot, taskId);
	for (const dir of [configDir, sessionsRoot, sessionDir]) {
		// The run directory holds tokens, personas and task text: keep it private to the user.
		mkdirSync(dir, dir === sessionDir ? { recursive: true, mode: 0o700 } : { recursive: true });
		if (!isRealDirectory(dir)) throw new Error(`Session path is not a real directory: ${dir}`);
	}
	if (durable) {
		for (const dir of [resolve(cwd), configDir, sessionsRoot, sessionDir]) {
			const fd = openSync(dir, "r");
			try { fsyncSync(fd); } finally { closeSync(fd); }
		}
	}
	return sessionDir;
}

// ─────────────────────────────────────────────────────────────────────────────
// Session directory resolution
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Resolve an existing real session directory without creating it.
 * Invalid IDs and missing/unsafe directories retain the callers' error shape.
 * Available IDs include only real directories and are sorted deterministically.
 */
export function resolveSessionDir(
	cwd: string,
	taskId: string,
): { sessionDir: string } | { error: string; available: string[]; sessionsRoot: string } {
	const configDir = resolve(cwd, ".pi");
	const sessionsRoot = join(configDir, "agent-sessions");
	const notFound = { error: "session directory not found", available: [] as string[], sessionsRoot };
	if (!isValidTaskId(taskId) || !isRealDirectory(configDir) || !isRealDirectory(sessionsRoot)) {
		return notFound;
	}

	const sessionDir = join(sessionsRoot, taskId);
	if (isRealDirectory(sessionDir)) return { sessionDir };
	try {
		notFound.available = readdirSync(sessionsRoot)
			.filter(id => isValidTaskId(id) && isRealDirectory(join(sessionsRoot, id)))
			.sort();
	} catch {
		// Parent directory unreadable — degrade to an empty list.
	}
	return notFound;
}

// ─────────────────────────────────────────────────────────────────────────────
// Extension path resolution
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Resolve declared extension files, throwing if any declaration cannot be found.
 * Bare/nested names and `./name` resolve under `<cwd>/extensions/`;
 * `extensions/name` (also with `./`) resolves relative to cwd. Absolute paths
 * are honored. Existing suffixes are kept; extensionless names try `.ts` first.
 * Relative names that are not found in the project are then tried, in order,
 * under each `fallbackDirs` entry (e.g. the extensions directory beside a
 * global persona), with any leading `extensions/` segment removed.
 * `npm:<name>` expands to every extension of the package installed in the first
 * of the `npmRoots` (`node_modules` directories) that holds it.
 */
export function resolveExtensionPaths(cwd: string, names: string[], fallbackDirs: string[] = [], npmRoots: string[] = []): string[] {
	const extDir = resolve(cwd, "extensions");
	return names.flatMap(name => {
		if (!name.trim()) throw new Error("[bootstrap-utils] empty extension declaration");
		if (name.trim().startsWith("npm:")) return resolvePackageExtensions(name.trim(), npmRoots);
		const declared = normalize(name.trim());
		const bases = isAbsolute(declared)
			? [resolve(declared)]
			: [
				resolve(declared.startsWith(`extensions${sep}`) ? cwd : extDir, declared),
				...fallbackDirs.map(dir => resolve(dir, declared.startsWith(`extensions${sep}`) ? declared.slice(`extensions${sep}`.length) : declared)),
			];
		const candidates = [...new Set(bases.flatMap(base => extname(base) ? [base] : [`${base}.ts`, base]))];
		const file = candidates.find(candidate => {
			try {
				return statSync(candidate).isFile();
			} catch {
				return false;
			}
		});
		if (!file) throw new Error(`[bootstrap-utils] extension not found: ${name} (tried ${candidates.join(", ")})`);
		return file;
	});
}

export const NPM_PACKAGE_NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/i;

/** The extension files an installed package declares in `pi.extensions`. Nothing is downloaded. */
function resolvePackageExtensions(declaration: string, npmRoots: string[]): string[] {
	const fail = (reason: string) => new Error(`[bootstrap-utils] ${declaration}: ${reason}`);
	const name = declaration.slice("npm:".length).trim();
	if (name.lastIndexOf("@") > 0) throw fail("version suffixes are not supported; name the installed package only");
	if (!NPM_PACKAGE_NAME.test(name)) throw fail("invalid npm package name");
	const root = npmRoots.map(dir => join(dir, name)).find(dir => existsSync(dir));
	if (!root) throw new Error(`[bootstrap-utils] extension package not installed: ${declaration} (looked in ${npmRoots.join(", ")}); install it with \`pi install ${declaration}\``);
	let entries: unknown;
	try { entries = readPiExtensions(root); }
	catch (error) { throw fail(`cannot read ${join(root, "package.json")}: ${(error as Error).message}`); }
	if (!isStringList(entries) || entries.length === 0) throw fail(`${join(root, "package.json")} declares no pi.extensions`);
	// The rest follows Pi's package manager: plain paths, `*`/`?` globs, then `!`, `+` and `-` overrides.
	const isOverride = (entry: string) => /^[!+-]/.test(entry);
	const found = entries.filter(entry => !isOverride(entry)).flatMap(entry => {
		if (/[*?]/.test(entry)) {
			return globSync(entry, { cwd: root }).map(match => resolve(root, match))
				.filter(path => relative(root, path).split(sep).every(segment => segment === ".." || !segment.startsWith(".")))
				.sort();
		}
		const path = resolve(root, entry);
		if (!existsSync(path)) throw fail(`pi.extensions entry ${JSON.stringify(entry)} does not exist`);
		return [path];
	}).flatMap(path => {
		// A glob can match a dangling symlink, which Pi skips.
		if (!existsSync(path)) return [];
		return statSync(path).isDirectory() ? discoverExtensions(path, fail) : [path];
	});
	const overrides = entries.filter(isOverride);
	const patterns = (prefix: string) => overrides.filter(entry => entry.startsWith(prefix)).map(entry => entry.slice(1));
	const [excluded, forced, banned] = [patterns("!"), patterns("+"), patterns("-")];
	const files = [...new Set(found)].filter(file => {
		const path = relative(root, file).split(sep).join("/");
		const exactly = (pattern: string) => [path, file].includes(pattern.replace(/^\.\//, ""));
		const glob = (pattern: string) => [path, basename(file), file].some(candidate => matchesGlob(candidate, pattern));
		return (!excluded.some(glob) || forced.some(exactly)) && !banned.some(exactly);
	});
	if (files.length === 0) throw fail("pi.extensions resolves to no extension files");
	return files;
}

/** A file's name for display. An installed package's file is often `index.ts`, so it is named from its package down. */
export function extensionShortName(path: string): string {
	const parts = path.split("/node_modules/");
	return parts.length > 1 ? parts.at(-1)! : basename(path);
}

const isFile = (path: string) => existsSync(path) && statSync(path).isFile();

/** What Pi loads from one directory's own `package.json` or `index.ts`/`index.js`; `undefined` if it has neither. */
function directoryExtensions(dir: string, fail: (reason: string) => Error): string[] | undefined {
	if (existsSync(join(dir, "package.json"))) {
		let entries: unknown;
		try { entries = readPiExtensions(dir); } catch { /* Pi ignores an unreadable manifest here. */ }
		const declared = isStringList(entries) ? entries.map(entry => resolve(dir, entry)).filter(path => existsSync(path)) : [];
		const nested = declared.find(path => !isFile(path));
		if (nested) throw fail(`nested pi.extensions directory entries are not supported (${nested})`);
		if (declared.length) return declared;
	}
	const index = ["index.ts", "index.js"].map(name => join(dir, name)).find(path => existsSync(path));
	return index ? [index] : undefined;
}

/** Pi's discovery for an extension directory: its own entry points, else its files and one level of subdirectories. */
function discoverExtensions(dir: string, fail: (reason: string) => Error): string[] {
	const own = directoryExtensions(dir, fail);
	if (own) return own;
	const ignoreFile = [".gitignore", ".ignore", ".fdignore"].map(name => join(dir, name)).find(path => existsSync(path));
	if (ignoreFile) throw fail(`ignore files are not supported (${ignoreFile}); list the files in pi.extensions`);
	return readdirSync(dir).sort().flatMap(name => {
		if (name.startsWith(".") || name === "node_modules") return [];
		const path = join(dir, name);
		if (!existsSync(path)) return [];
		if (statSync(path).isDirectory()) return directoryExtensions(path, fail) ?? [];
		return /\.(ts|js)$/.test(name) ? [path] : [];
	});
}

const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === "string");

/** `pi.extensions` of the `package.json` in `dir`, unchecked. */
function readPiExtensions(dir: string): unknown {
	return JSON.parse(readFileSync(join(dir, "package.json"), "utf8").replace(/^\uFEFF/, ""))?.pi?.extensions;
}

// ─────────────────────────────────────────────────────────────────────────────
// Node runtime resolution for command-node launchers and TypeScript runners
// ─────────────────────────────────────────────────────────────────────────────

type NodeProbeResult = { ok: true; version: string } | { ok: false; reason: string };
const nodeVerificationCache = new Map<string, NodeProbeResult>();
const MIN_STRIP_TYPES_NODE_MAJOR = 26;

function verifyNodeCandidate(candidate: string, env: NodeJS.ProcessEnv, cwd?: string): NodeProbeResult {
	let resolved: string;
	let st: ReturnType<typeof statSync>;
	try {
		accessSync(candidate, constants.X_OK);
		if (!statSync(candidate).isFile()) {
			return { ok: false, reason: `${candidate} is not a regular file` };
		}
		resolved = realpathSync(candidate);
		st = statSync(resolved, { bigint: true });
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		return { ok: false, reason: `${candidate} is not executable (${msg})` };
	}

	const cacheKey = `${candidate}\0${resolved}\0${cwd ?? ""}\0${st.dev}:${st.ino}:${st.mtimeNs}:${st.size}`;
	const cached = nodeVerificationCache.get(cacheKey);
	if (cached) return cached;

	const result = spawnSync(candidate, ["--experimental-strip-types", "--version"], {
		encoding: "utf8",
		timeout: 5000,
		stdio: ["ignore", "pipe", "pipe"],
		env,
		...(cwd ? { cwd } : {}),
	});
	let probe: NodeProbeResult;
	const timedOut = (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
	if (result.error) {
		probe = { ok: false, reason: `${candidate} failed to execute: ${result.error.message}` };
	} else if (result.status !== 0 || result.signal) {
		const detail = (result.stderr || result.stdout || "").trim().slice(0, 200);
		probe = {
			ok: false,
			reason: `${candidate} rejected --experimental-strip-types --version (exit ${result.status ?? result.signal}${detail ? `: ${detail}` : ""})`,
		};
	} else {
		const versionText = (result.stdout ?? "").trim();
		const match = /^v(\d+)\.\d+\.\d+(?:[-+][^\s]*)?$/.exec(versionText);
		if (!match) {
			probe = {
				ok: false,
				reason: `${candidate} does not appear to be Node.js (--experimental-strip-types --version printed ${JSON.stringify(versionText || "(empty)")})`,
			};
		} else if (Number(match[1]) < MIN_STRIP_TYPES_NODE_MAJOR) {
			probe = {
				ok: false,
				reason: `${candidate} is Node ${versionText}, which is too old; Node 26+ supporting --experimental-strip-types is required`,
			};
		} else {
			probe = { ok: true, version: versionText };
		}
	}
	if (!timedOut) nodeVerificationCache.set(cacheKey, probe);
	return probe;
}

/**
 * Resolve and verify a real Node binary supporting `--experimental-strip-types`.
 * Checks `BOOTSTRAP_NODE` override first (failing closed if invalid), then `execPath`
 * only when its basename is `node`/`nodejs` and it passes verification, then `node`/`nodejs` on `PATH`.
 */
export function resolveNodeBinary(env: NodeJS.ProcessEnv = process.env, execPath: string = process.execPath, cwd?: string): string {
	if (env.BOOTSTRAP_NODE !== undefined) {
		const override = env.BOOTSTRAP_NODE;
		if (!override.trim() || override.includes("\0")) {
			throw new Error(
				`Invalid BOOTSTRAP_NODE override (${JSON.stringify(override)}). ` +
				`Point BOOTSTRAP_NODE to a Node 26+ binary supporting --experimental-strip-types, or unset BOOTSTRAP_NODE.`,
			);
		}
		let candidate: string | undefined;
		if (isAbsolute(override)) {
			candidate = override;
		} else if (override.includes("/") || override.includes(sep)) {
			throw new Error(
				`Invalid BOOTSTRAP_NODE override (${JSON.stringify(override)}): must be an absolute path or an executable name on PATH. ` +
				`Point BOOTSTRAP_NODE to a Node 26+ binary supporting --experimental-strip-types, or unset BOOTSTRAP_NODE.`,
			);
		} else {
			for (const dir of (env.PATH ?? "").split(delimiter)) {
				if (!dir) continue;
				const entry = resolve(dir, override);
				try {
					accessSync(entry, constants.X_OK);
					if (statSync(entry).isFile()) { candidate = entry; break; }
				} catch { /* try next */ }
			}
			if (!candidate) {
				throw new Error(
					`Invalid BOOTSTRAP_NODE (${override}): "${override}" was not found on PATH. ` +
					`Point BOOTSTRAP_NODE to a Node 26+ binary supporting --experimental-strip-types, or unset BOOTSTRAP_NODE.`,
				);
			}
		}
		const verified = verifyNodeCandidate(candidate, env, cwd);
		if (!verified.ok) {
			throw new Error(
				`Invalid BOOTSTRAP_NODE (${override}): ${verified.reason}. ` +
				`Point BOOTSTRAP_NODE to a Node 26+ binary supporting --experimental-strip-types, or unset BOOTSTRAP_NODE.`,
			);
		}
		return candidate;
	}

	let execPathFailure: string | undefined;
	if (execPath) {
		const base = basename(execPath);
		if (base === "node" || base === "nodejs") {
			const verified = verifyNodeCandidate(execPath, env, cwd);
			if (verified.ok) return execPath;
			execPathFailure = `runtime executable "${execPath}" failed verification (${verified.reason})`;
		} else {
			execPathFailure = `runtime executable "${execPath}" is not node (basename "${base}")`;
		}
	}

	const checked = new Set<string>();
	const pathFailures: string[] = [];
	for (const name of ["node", "nodejs"]) {
		for (const dir of (env.PATH ?? "").split(delimiter)) {
			if (!dir) continue;
			const candidate = resolve(dir, name);
			if (checked.has(candidate)) continue;
			checked.add(candidate);
			try {
				accessSync(candidate, constants.X_OK);
				if (!statSync(candidate).isFile()) continue;
			} catch {
				continue;
			}
			const verified = verifyNodeCandidate(candidate, env, cwd);
			if (verified.ok) return candidate;
			pathFailures.push(verified.reason);
		}
	}

	const details: string[] = [];
	if (execPathFailure) details.push(execPathFailure);
	if (pathFailures.length > 0) details.push(`PATH candidates failed: ${pathFailures.join("; ")}`);
	else details.push(`no usable "node" or "nodejs" was found on PATH`);
	throw new Error(
		`Required Node binary for command nodes was not found (${details.join("; ")}). ` +
		`Install Node 26+ supporting --experimental-strip-types on PATH or set BOOTSTRAP_NODE.`,
	);
}
