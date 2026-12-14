/** Install-free production TypeScript check against declarations from an installed Pi package. */
import { accessSync, constants, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { runSupervised } from "../test-harness.ts";

export const TYPECHECK_TSC_ENV = "PI_BOOTSTRAP_TYPECHECK_TSC";
export const TYPECHECK_PI_ROOT_ENV = "PI_BOOTSTRAP_TYPECHECK_PI_ROOT";
const SUPPORTED_NODE_TYPES_MAJOR = 22;
const VERSION_PROBE_TIMEOUT_MS = 10_000;
const KILL_GRACE_MS = 1_000;
const SUPPORTED_PI_VERSION_RANGE = "1.5.x–1.8.0, 1.10.0";
const PI_PACKAGE_NAMES = ["@earendil-works/pi-coding-agent", "@mariozechner/pi-coding-agent"] as const;
const AGENT_CORE_PACKAGE_NAMES = ["@earendil-works/pi-agent-core", "@mariozechner/pi-agent-core"] as const;
const AI_PACKAGE_NAMES = ["@earendil-works/pi-ai", "@mariozechner/pi-ai"] as const;
const AI_SUBPATHS = ["compat", "models", "oauth", "providers/all"] as const;
const TUI_PACKAGE_NAMES = ["@earendil-works/pi-tui", "@mariozechner/pi-tui"] as const;
const TYPEBOX_SUBPATHS = ["compile", "value"] as const;

export interface TypecheckOptions {
	/** Extension checkout root containing bootstrap.ts, coms.ts, and the production source directories. */
	projectRoot: string;
	env?: NodeJS.ProcessEnv;
	strict?: boolean;
	timeoutMs?: number;
	graceMs?: number;
	out?: { write(text: string): unknown };
}
export interface TypecheckResult {
	exitCode: number;
	ran: boolean;
	timedOut: boolean;
	compilerPath?: string;
	piRoot?: string;
	files: string[];
	output: string;
	summary: string;
}
interface PackageDeclaration {
	name: string;
	version: string;
	packageDir: string;
	declarationPath: string;
}
interface DeclarationSet {
	pi: PackageDeclaration;
	agentCore: PackageDeclaration;
	ai: PackageDeclaration;
	aiSubpaths: Record<typeof AI_SUBPATHS[number], string>;
	tui: PackageDeclaration;
	typebox: PackageDeclaration;
	typeboxSubpaths: Record<typeof TYPEBOX_SUBPATHS[number], string>;
	node: PackageDeclaration;
	typeRoots: string;
}
interface PackageMetadata {
	name: string;
	version: string;
	types?: string;
	raw: Record<string, unknown>;
}

function isWithin(parent: string, target: string): boolean {
	const rel = relative(parent, target);
	return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}
function readPackage(packageDir: string): PackageMetadata | undefined {
	try {
		const file = join(packageDir, "package.json");
		if (!lstatSync(file).isFile()) return undefined;
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (!parsed || typeof parsed !== "object") return undefined;
		const value = parsed as Record<string, unknown>;
		if (typeof value.name !== "string" || typeof value.version !== "string") return undefined;
		const typePath = typeof value.types === "string" ? value.types : typeof value.typings === "string" ? value.typings : undefined;
		return { name: value.name, version: value.version, types: typePath, raw: value };
	} catch {
		return undefined;
	}
}
function packageDeclarationPath(packageDir: string, path: string): string | undefined {
	const declarationPath = resolve(packageDir, path);
	if (!isWithin(resolve(packageDir), declarationPath)) return undefined;
	try { return statSync(declarationPath).isFile() ? realpathSync(declarationPath) : undefined; } catch { return undefined; }
}
function typeEntry(packageDir: string, packageName: string): PackageDeclaration | undefined {
	const metadata = readPackage(packageDir);
	if (!metadata || !metadata.types) return undefined;
	const declarationPath = packageDeclarationPath(packageDir, metadata.types);
	if (!declarationPath) return undefined;
	return { name: packageName, version: metadata.version, packageDir: resolve(packageDir), declarationPath };
}
function exportTypeTargets(value: unknown): string[] {
	if (!value || typeof value !== "object") return [];
	const object = value as Record<string, unknown>;
	const targets = typeof object.types === "string" ? [object.types] : [];
	return [...targets, ...Object.entries(object).filter(([key]) => key !== "types").flatMap(([, child]) => exportTypeTargets(child))];
}
function packageSubpathDeclaration(pkg: PackageDeclaration, subpath: string): string | undefined {
	const metadata = readPackage(pkg.packageDir);
	if (!metadata) return undefined;
	const candidates: string[] = [];
	const exports = metadata.raw.exports;
	if (exports && typeof exports === "object") {
		const exportEntry = (exports as Record<string, unknown>)[`./${subpath}`];
		candidates.push(...exportTypeTargets(exportEntry));
	}
	const typesVersions = metadata.raw.typesVersions;
	if (typesVersions && typeof typesVersions === "object") {
		for (const versionMap of Object.values(typesVersions as Record<string, unknown>)) {
			if (!versionMap || typeof versionMap !== "object") continue;
			const value = (versionMap as Record<string, unknown>)[subpath];
			if (Array.isArray(value)) candidates.push(...value.filter((entry): entry is string => typeof entry === "string"));
		}
	}
	if (metadata.types) {
		const typeFile = metadata.types;
		const extension = typeFile.endsWith(".d.mts") ? ".d.mts" : ".d.ts";
		const base = dirname(typeFile);
		candidates.push(join(base, `${subpath}${extension}`), join(base, subpath, `index${extension}`));
	}
	for (const candidate of candidates) {
		const declarationPath = packageDeclarationPath(pkg.packageDir, candidate);
		if (declarationPath) return declarationPath;
	}
	return undefined;
}
function nodeModulesDirs(root: string): string[] {
	const result: string[] = [];
	let directory = resolve(root);
	while (true) {
		const candidate = directory.endsWith(`${sep}node_modules`) || directory === "node_modules"
			? directory
			: join(directory, "node_modules");
		if (!result.includes(candidate)) result.push(candidate);
		const parent = dirname(directory);
		if (parent === directory) break;
		directory = parent;
	}
	return result;
}
function packageCandidates(root: string, names: readonly string[], mainPackage?: PackageDeclaration): string[] {
	const candidates: string[] = [];
	if (mainPackage) for (const name of names) candidates.push(join(mainPackage.packageDir, "node_modules", name));
	for (const modules of nodeModulesDirs(root)) for (const name of names) candidates.push(join(modules, name));
	return [...new Set(candidates)];
}
function findPackage(root: string, names: readonly string[], mainPackage?: PackageDeclaration): PackageDeclaration | undefined {
	if (mainPackage && names.includes(mainPackage.name as never)) return mainPackage;
	for (const candidate of packageCandidates(root, names, mainPackage)) {
		const declaration = typeEntry(candidate, names.find(name => readPackage(candidate)?.name === name) ?? names[0]);
		if (declaration) return declaration;
	}
	return undefined;
}
function findNodeTypes(root: string, mainPackage: PackageDeclaration): { declaration?: PackageDeclaration; unsupported?: string; typeRoots?: string } {
	let unsupported: string | undefined;
	for (const candidate of packageCandidates(root, ["@types/node"], mainPackage)) {
		const metadata = readPackage(candidate);
		if (!metadata) continue;
		const entry = typeEntry(candidate, "@types/node");
		if (!entry) continue;
		const major = Number(metadata.version.split(".")[0]);
		if (major === SUPPORTED_NODE_TYPES_MAJOR) return { declaration: entry, typeRoots: dirname(candidate) };
		unsupported ??= `found @types/node ${metadata.version} at ${candidate}; this gate requires the packaged Node 22 declarations`;
	}
	return { unsupported, typeRoots: undefined };
}

function pathEntries(pathValue: string | undefined): string[] {
	return (pathValue ?? "").split(delimiter).filter(Boolean);
}
function executableOnPath(name: string, env: NodeJS.ProcessEnv): string | undefined {
	for (const entry of pathEntries(env.PATH)) {
		const candidate = join(entry, name);
		try {
			if (statSync(candidate).isFile()) {
				accessSync(candidate, constants.X_OK);
				return realpathSync(candidate);
			}
		} catch { /* continue searching PATH */ }
	}
	return undefined;
}
function resolveCompiler(env: NodeJS.ProcessEnv, projectRoot: string): { path?: string; issue?: string } {
	const override = env[TYPECHECK_TSC_ENV];
	if (!override) {
		const found = executableOnPath("tsc", env);
		return found ? { path: found } : { issue: "TypeScript compiler `tsc` was not found on PATH" };
	}
	const candidate = resolve(projectRoot, override);
	try {
		if (!statSync(candidate).isFile()) return { issue: `${TYPECHECK_TSC_ENV} is not a file: ${candidate}` };
		accessSync(candidate, constants.X_OK);
		return { path: realpathSync(candidate) };
	} catch {
		return { issue: `${TYPECHECK_TSC_ENV} does not name an executable compiler: ${candidate}` };
	}
}
function piPackageRootFromExecutable(env: NodeJS.ProcessEnv): string | undefined {
	const piExecutable = executableOnPath("pi", env);
	if (!piExecutable) return undefined;
	let directory = dirname(piExecutable);
	while (true) {
		const metadata = readPackage(directory);
		if (metadata && PI_PACKAGE_NAMES.includes(metadata.name as typeof PI_PACKAGE_NAMES[number])) return realpathSync(directory);
		const parent = dirname(directory);
		if (parent === directory) return undefined;
		directory = parent;
	}
}
function resolvePiRoot(env: NodeJS.ProcessEnv, projectRoot: string): { root?: string; issue?: string } {
	const override = env[TYPECHECK_PI_ROOT_ENV];
	if (override) {
		const candidate = resolve(projectRoot, override);
		try {
			if (!statSync(candidate).isDirectory()) return { issue: `${TYPECHECK_PI_ROOT_ENV} is not a directory: ${candidate}` };
			return { root: realpathSync(candidate) };
		} catch {
			return { issue: `${TYPECHECK_PI_ROOT_ENV} does not name an existing Pi package root: ${candidate}` };
		}
	}
	const root = piPackageRootFromExecutable(env);
	return root ? { root } : { issue: `could not discover the packaged Pi root from the pi executable on PATH; set ${TYPECHECK_PI_ROOT_ENV}` };
}
function isSupportedPiVersion(version: string): boolean {
	const match = /^(\d+)\.(\d+)\.(\d+)(?:\+[0-9A-Za-z.-]+)?$/.exec(version);
	if (!match) return false;
	const [, majorText, minorText, patchText] = match;
	const major = Number(majorText), minor = Number(minorText), patch = Number(patchText);
	return major === 1 && ((minor >= 5 && (minor < 8 || (minor === 8 && patch === 0))) || (minor === 10 && patch === 0));
}
function declarationSet(root: string): { declarations?: DeclarationSet; issues: string[] } {
	const rootMetadata = readPackage(root);
	let main: PackageDeclaration | undefined;
	if (rootMetadata && PI_PACKAGE_NAMES.includes(rootMetadata.name as typeof PI_PACKAGE_NAMES[number])) {
		main = typeEntry(root, rootMetadata.name);
		if (!main) return { issues: [`Pi package at ${root} has no valid TypeScript declarations; set ${TYPECHECK_PI_ROOT_ENV} to an npm-installed @earendil-works/pi-coding-agent package root`] };
	} else {
		main = findPackage(root, PI_PACKAGE_NAMES);
	}
	if (!main) return { issues: [`Pi coding-agent declarations not found under ${root}; set ${TYPECHECK_PI_ROOT_ENV} to an npm-installed @earendil-works/pi-coding-agent package root`] };

	const issues: string[] = [];
	const agentCore = findPackage(root, AGENT_CORE_PACKAGE_NAMES, main);
	if (!agentCore) issues.push(`Pi agent-core declarations not found under ${root}`);
	const ai = findPackage(root, AI_PACKAGE_NAMES, main);
	if (!ai) issues.push(`Pi AI declarations not found under ${root}`);
	const tui = findPackage(root, TUI_PACKAGE_NAMES, main);
	if (!tui) issues.push(`Pi TUI declarations not found under ${root}`);
	const typebox = findPackage(root, ["typebox", "@sinclair/typebox"], main);
	if (!typebox) issues.push(`Pi-packaged TypeBox declarations not found under ${root}`);
	const nodeTypes = findNodeTypes(root, main);
	if (!nodeTypes.declaration) issues.push(nodeTypes.unsupported ?? `Node 22 declarations (@types/node) not found under ${root}`);

	const aiSubpaths = {} as Record<typeof AI_SUBPATHS[number], string>;
	if (ai) {
		for (const subpath of AI_SUBPATHS) {
			const declaration = packageSubpathDeclaration(ai, subpath);
			if (declaration) aiSubpaths[subpath] = declaration;
			else issues.push(`Pi AI declaration for ./${subpath} not found in ${ai.version}`);
		}
	}
	const typeboxSubpaths = {} as Record<typeof TYPEBOX_SUBPATHS[number], string>;
	if (typebox) {
		for (const subpath of TYPEBOX_SUBPATHS) {
			const declaration = packageSubpathDeclaration(typebox, subpath);
			if (declaration) typeboxSubpaths[subpath] = declaration;
			else issues.push(`Pi-packaged TypeBox declaration for ./${subpath} not found in ${typebox.version}`);
		}
	}

	if (!isSupportedPiVersion(main.version)) {
		issues.push(`Pi version ${main.version} is outside the supported range ${SUPPORTED_PI_VERSION_RANGE} described in bootstrap/README.md`);
	}
	if (ai && tui && (ai.version !== main.version || tui.version !== main.version)) {
		issues.push(`Pi package versions do not match: Pi ${main.version}, Pi AI ${ai.version}, Pi TUI ${tui.version}`);
	}
	if (issues.length || !agentCore || !ai || !tui || !typebox || !nodeTypes.declaration || !nodeTypes.typeRoots) return { issues };
	return {
		issues,
		declarations: {
			pi: main,
			agentCore,
			ai,
			aiSubpaths,
			tui,
			typebox,
			typeboxSubpaths,
			node: nodeTypes.declaration,
			typeRoots: nodeTypes.typeRoots,
		},
	};
}

function isTestSupport(filePath: string): boolean {
	const normalized = filePath.split(sep).join("/");
	return /(?:^|\/)(?:test-support|__tests__)(?:\/|$)/.test(normalized)
		|| normalized === "bootstrap/run-tests.ts"
		|| normalized === "bootstrap/test-harness.ts"
		|| /\.test(?:-helpers)?\.ts$/.test(normalized);
}
function collectTypeScript(directory: string, root: string, files: string[]): void {
	let entries;
	try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return; }
	for (const entry of entries) {
		const full = join(directory, entry.name);
		if (entry.isDirectory()) {
			if (entry.name !== "node_modules" && entry.name !== ".git" && !isTestSupport(relative(root, full))) collectTypeScript(full, root, files);
		} else if (entry.isFile() && entry.name.endsWith(".ts") && !isTestSupport(relative(root, full))) {
			files.push(resolve(full));
		}
	}
}
export function productionTypecheckRoots(projectRoot: string): string[] {
	const root = resolve(projectRoot);
	const roots = ["bootstrap.ts", "coms.ts", "subagent-widget.ts"]
		.map(file => join(root, file))
		.filter(file => { try { return statSync(file).isFile(); } catch { return false; } });
	for (const directory of ["bootstrap", "factory", "subagent-widget"]) collectTypeScript(join(root, directory), root, roots);
	return [...new Set(roots.map(file => resolve(file)))].sort();
}
function formatDeclarations(declarations: DeclarationSet): string {
	return [
		`Pi ${declarations.pi.version}`,
		`Pi agent-core ${declarations.agentCore.version}`,
		`Pi AI ${declarations.ai.version}`,
		`Pi TUI ${declarations.tui.version}`,
		`TypeBox ${declarations.typebox.version}`,
		`Node declarations @types/node ${declarations.node.version}`,
	].join(", ");
}
function output(options: TypecheckOptions, text: string): void {
	options.out?.write(`${text}\n`);
}
function errorDetail(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	return `${error.message}${"code" in error ? ` (${String(error.code)})` : ""}`;
}
function unverified(options: TypecheckOptions, reason: string, files: string[]): TypecheckResult {
	const strict = options.strict ?? options.env?.PI_BOOTSTRAP_TEST_STRICT === "1";
	const line = `UNVERIFIED: typecheck not run: ${reason}`;
	const summary = strict ? `${line}\nFAILED: --strict requires the TypeScript compiler and supported Pi declarations` : line;
	output(options, summary);
	return { exitCode: strict ? 1 : 0, ran: false, timedOut: false, files, output: "", summary };
}

/** Run the named strict typecheck without adding a package manifest or dependencies to the checkout. */
export async function runTypecheck(options: TypecheckOptions): Promise<TypecheckResult> {
	const env = options.env ?? process.env;
	const projectRoot = resolve(options.projectRoot);
	const files = productionTypecheckRoots(projectRoot);
	if (files.length === 0) {
		const summary = "FAILED: typecheck found no production TypeScript roots";
		output(options, summary);
		return { exitCode: 1, ran: false, timedOut: false, files, output: "", summary };
	}
	const compiler = resolveCompiler(env, projectRoot);
	const piRoot = resolvePiRoot(env, projectRoot);
	const prerequisiteIssues = [compiler.issue, piRoot.issue].filter((value): value is string => Boolean(value));
	if (prerequisiteIssues.length) return unverified(options, prerequisiteIssues.join("; "), files);
	const declarations = declarationSet(piRoot.root!);
	if (declarations.issues.length) return unverified(options, declarations.issues.join("; "), files);

	// The prerequisite checks above keep missing or invalid declarations out of compiler diagnostics.
	let probe: Awaited<ReturnType<typeof runSupervised>>;
	try {
		probe = await runSupervised(compiler.path!, ["--version"], {
			cwd: projectRoot,
			env,
			timeoutMs: VERSION_PROBE_TIMEOUT_MS,
			graceMs: KILL_GRACE_MS,
		});
	} catch (error) {
		const summary = `FAILED: could not start compiler version probe: ${errorDetail(error)}`;
		output(options, summary);
		return { exitCode: 1, ran: true, timedOut: false, compilerPath: compiler.path, piRoot: piRoot.root, files, output: "", summary };
	}
	if (probe.timedOut) {
		const summary = `FAILED: TypeScript compiler version probe timed out after ${VERSION_PROBE_TIMEOUT_MS} ms`;
		output(options, summary);
		return { exitCode: 1, ran: true, timedOut: true, compilerPath: compiler.path, piRoot: piRoot.root, files, output: probe.stdout + probe.stderr, summary };
	}
	if (probe.code !== 0) {
		const detail = (probe.stderr || probe.stdout).trim();
		const summary = `FAILED: TypeScript compiler version probe exited ${probe.code ?? "without a status"}${detail ? `: ${detail}` : ""}`;
		output(options, summary);
		return { exitCode: 1, ran: true, timedOut: false, compilerPath: compiler.path, piRoot: piRoot.root, files, output: probe.stdout + probe.stderr, summary };
	}
	const compilerVersion = (probe.stdout + probe.stderr).trim().replace(/^Version\s+/i, "").split(/\r?\n/, 1)[0] || "unknown";
	const compilerLine = `TypeScript compiler: ${compilerVersion} (${compiler.path})`;
	const declarationLine = `Pi declarations: ${formatDeclarations(declarations.declarations!)}`;
	const caveat = "Node 22 declarations are used; they do not establish Node 26 type coverage.";
	output(options, compilerLine);
	output(options, declarationLine);
	output(options, caveat);

	let tempRoot: string | undefined;
	try {
		tempRoot = mkdtempSync(join(tmpdir(), "bootstrap-typecheck-"));
		const d = declarations.declarations!;
		const aiViewPath = join(tempRoot, "pi-ai-extension-view.d.ts");
		writeFileSync(aiViewPath, `export * from ${JSON.stringify(d.ai.declarationPath)};\nexport { Type, Static, TSchema } from ${JSON.stringify(d.typebox.declarationPath)};\n`, { mode: 0o600 });
		const aliases: Record<string, string[]> = {
			"@mariozechner/pi-coding-agent": [d.pi.declarationPath],
			"@earendil-works/pi-coding-agent": [d.pi.declarationPath],
			"@mariozechner/pi-agent-core": [d.agentCore.declarationPath],
			"@earendil-works/pi-agent-core": [d.agentCore.declarationPath],
			"@mariozechner/pi-tui": [d.tui.declarationPath],
			"@earendil-works/pi-tui": [d.tui.declarationPath],
			"typebox": [d.typebox.declarationPath],
			"@sinclair/typebox": [d.typebox.declarationPath],
		};
		for (const name of AI_PACKAGE_NAMES) {
			aliases[name] = [aiViewPath];
			for (const subpath of AI_SUBPATHS) aliases[`${name}/${subpath}`] = [d.aiSubpaths[subpath]];
		}
		for (const subpath of TYPEBOX_SUBPATHS) {
			aliases[`typebox/${subpath}`] = [d.typeboxSubpaths[subpath]];
			aliases[`@sinclair/typebox/${subpath}`] = [d.typeboxSubpaths[subpath]];
		}
		const config = {
			compilerOptions: {
				target: "ES2024",
				module: "ESNext",
				moduleResolution: "Bundler",
				strict: true,
				noEmit: true,
				skipLibCheck: true,
				allowImportingTsExtensions: true,
				resolveJsonModule: true,
				forceConsistentCasingInFileNames: true,
				types: ["node"],
				typeRoots: [d.typeRoots],
				paths: aliases,
			},
			files,
		};
		const configPath = join(tempRoot, "tsconfig.json");
		writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
		const timeoutMs = options.timeoutMs ?? 300_000;
		let result: Awaited<ReturnType<typeof runSupervised>>;
		try {
			result = await runSupervised(compiler.path!, ["--project", configPath], {
				cwd: projectRoot,
				env,
				timeoutMs,
				graceMs: options.graceMs ?? KILL_GRACE_MS,
			});
		} catch (error) {
			const status = `FAILED: could not start compiler: ${errorDetail(error)}`;
			output(options, status);
			return {
				exitCode: 1,
				ran: true,
				timedOut: false,
				compilerPath: compiler.path,
				piRoot: piRoot.root,
				files,
				output: "",
				summary: `${compilerLine}\n${declarationLine}\n${caveat}\n${status}`,
			};
		}
		const compilerOutput = result.stdout + result.stderr;
		if (compilerOutput) options.out?.write(compilerOutput);
		const status = result.timedOut
			? `FAILED: typecheck timed out after ${timeoutMs} ms; compiler process group was killed`
			: result.code === 0
				? "PASS: strict production typecheck completed with no diagnostics"
				: `FAILED: TypeScript compiler exited ${result.code ?? "without a status"}; diagnostics are not downgraded in default mode`;
		output(options, status);
		return {
			exitCode: result.timedOut ? 124 : result.code ?? 1,
			ran: true,
			timedOut: result.timedOut,
			compilerPath: compiler.path,
			piRoot: piRoot.root,
			files,
			output: compilerOutput,
			summary: `${compilerLine}\n${declarationLine}\n${caveat}\n${status}`,
		};
	} finally {
		if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
	}
}
