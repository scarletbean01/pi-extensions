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
const PI_PACKAGE_NAMES = ["@earendil-works/pi-coding-agent", "@mariozechner/pi-coding-agent"] as const;
const AI_PACKAGE_NAMES = ["@earendil-works/pi-ai", "@mariozechner/pi-ai"] as const;
const TUI_PACKAGE_NAMES = ["@earendil-works/pi-tui", "@mariozechner/pi-tui"] as const;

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
	ai: PackageDeclaration;
	tui: PackageDeclaration;
	typebox: PackageDeclaration;
	node: PackageDeclaration;
	typeRoots: string;
}

function isWithin(parent: string, target: string): boolean {
	const rel = relative(parent, target);
	return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}
function readPackage(packageDir: string): { name: string; version: string; types?: string } | undefined {
	try {
		const file = join(packageDir, "package.json");
		if (!lstatSync(file).isFile()) return undefined;
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (!parsed || typeof parsed !== "object") return undefined;
		const value = parsed as Record<string, unknown>;
		if (typeof value.name !== "string" || typeof value.version !== "string") return undefined;
		const typePath = typeof value.types === "string" ? value.types : typeof value.typings === "string" ? value.typings : undefined;
		return { name: value.name, version: value.version, types: typePath };
	} catch {
		return undefined;
	}
}
function typeEntry(packageDir: string, packageName: string): PackageDeclaration | undefined {
	const metadata = readPackage(packageDir);
	if (!metadata || !metadata.types) return undefined;
	const declarationPath = resolve(packageDir, metadata.types);
	if (!isWithin(resolve(packageDir), declarationPath)) return undefined;
	try {
		if (!statSync(declarationPath).isFile()) return undefined;
		return { name: packageName, version: metadata.version, packageDir: resolve(packageDir), declarationPath: realpathSync(declarationPath) };
	} catch {
		return undefined;
	}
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
function declarationSet(root: string): { declarations?: DeclarationSet; issues: string[] } {
	const issues: string[] = [];
	let main: PackageDeclaration | undefined;
	const rootMetadata = readPackage(root);
	if (rootMetadata && PI_PACKAGE_NAMES.includes(rootMetadata.name as typeof PI_PACKAGE_NAMES[number])) {
		main = typeEntry(root, rootMetadata.name);
		if (!main) issues.push(`Pi package at ${root} has no valid TypeScript declarations in its package manifest`);
	}
	main ??= findPackage(root, PI_PACKAGE_NAMES);
	if (!main) issues.push(`Pi coding-agent declarations not found under ${root}`);
	const ai = findPackage(root, AI_PACKAGE_NAMES, main);
	if (!ai) issues.push(`Pi AI declarations not found under ${root}`);
	const tui = findPackage(root, TUI_PACKAGE_NAMES, main);
	if (!tui) issues.push(`Pi TUI declarations not found under ${root}`);
	const typebox = findPackage(root, ["typebox", "@sinclair/typebox"], main);
	if (!typebox) issues.push(`Pi-packaged TypeBox declarations not found under ${root}`);
	const nodeTypes = main ? findNodeTypes(root, main) : {};
	if (!nodeTypes.declaration) issues.push(nodeTypes.unsupported ?? `Node 22 declarations (@types/node) not found under ${root}`);
	if (issues.length || !main || !ai || !tui || !typebox || !nodeTypes.declaration || !nodeTypes.typeRoots) return { issues };
	return {
		issues,
		declarations: { pi: main, ai, tui, typebox, node: nodeTypes.declaration, typeRoots: nodeTypes.typeRoots },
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
		`Pi AI ${declarations.ai.version}`,
		`Pi TUI ${declarations.tui.version}`,
		`TypeBox ${declarations.typebox.version}`,
		`Node declarations @types/node ${declarations.node.version}`,
	].join(", ");
}
function output(options: TypecheckOptions, text: string): void {
	options.out?.write(`${text}\n`);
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

	// Validate every required declaration before even probing `tsc --version`, so bad package paths never produce compiler noise.
	const probe = await runSupervised(compiler.path!, ["--version"], {
		cwd: projectRoot,
		env,
		timeoutMs: VERSION_PROBE_TIMEOUT_MS,
		graceMs: KILL_GRACE_MS,
	});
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
		const aliases: Record<string, string[]> = {
			"@mariozechner/pi-coding-agent": [d.pi.declarationPath],
			"@earendil-works/pi-coding-agent": [d.pi.declarationPath],
			"@mariozechner/pi-ai": [d.ai.declarationPath],
			"@earendil-works/pi-ai": [d.ai.declarationPath],
			"@mariozechner/pi-tui": [d.tui.declarationPath],
			"@earendil-works/pi-tui": [d.tui.declarationPath],
			"@sinclair/typebox": [d.typebox.declarationPath],
		};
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
		const result = await runSupervised(compiler.path!, ["--project", configPath], {
			cwd: projectRoot,
			env,
			timeoutMs,
			graceMs: options.graceMs ?? KILL_GRACE_MS,
		});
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
