import { createHash } from "node:crypto";
import { accessSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, resolve } from "node:path";
import { findExecutableOnPath } from "../bootstrap/host.ts";

const UNIT_NAME = "pi-factory.service";
export const SERVICE_INSTALL_COMMAND = "pi-factory install";
export const SERVICE_ENABLE_COMMAND = `systemctl --user daemon-reload && systemctl --user enable --now ${UNIT_NAME}`;
const ENV_TEMPLATE = "# Optional systemd EnvironmentFile. Use NAME=value (no export).\n# Add shell-only credentials or daemon settings here; keep this file private.\n";

function pathsFor(env: NodeJS.ProcessEnv) {
	const home = homedir();
	if (!isAbsolute(home)) throw new Error("An absolute home directory is required for pi-factory service setup.");
	const xdg = env.XDG_CONFIG_HOME;
	const config = xdg && isAbsolute(xdg) ? xdg : resolve(home, ".config");
	return {
		home,
		link: resolve(home, ".local/bin/pi-factory"),
		unit: resolve(config, "systemd/user", UNIT_NAME),
		environment: resolve(config, "pi-factory/daemon.env"),
		receipt: resolve(config, "pi-factory/install.json"),
	};
}

type InstallPaths = ReturnType<typeof pathsFor>;

function inspect(path: string) {
	return lstatSync(path, { bigint: true, throwIfNoEntry: false });
}

interface InstallReceipt {
	version: 2;
	link: { identity: string; target: string };
	unit: { identity: string; sha256: string };
}

// Device numbers can change on remount, and ctime changes even on chmod. The inode
// and creation time distinguish replacements on the same filesystem without either.
function identity(entry: NonNullable<ReturnType<typeof inspect>>): string {
	return `${entry.ino}:${entry.birthtimeNs}`;
}

function digest(bytes: string | Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function readReceipt(path: string): InstallReceipt | undefined {
	const entry = inspect(path);
	if (!entry) return undefined;
	try {
		if (entry.isFile()) {
			const value = JSON.parse(readFileSync(path, "utf8"));
			if (value?.version === 2 &&
				[value.link?.identity, value.unit?.identity].every(id => typeof id === "string" && /^\d+:-?\d+$/.test(id)) &&
				typeof value.link?.target === "string" && isAbsolute(value.link.target) &&
				typeof value.unit?.sha256 === "string" && /^[a-f0-9]{64}$/.test(value.unit.sha256)) return value;
		}
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
	}
	throw new Error(`Invalid or unsupported installation receipt at ${path}; refusing to change service files.`);
}

function checkOwnership(paths: InstallPaths, receipt: InstallReceipt | undefined): string[] {
	const owned: string[] = [];
	for (const key of ["link", "unit"] as const) {
		const path = paths[key];
		const entry = inspect(path);
		if (!entry) continue;
		if (!receipt || identity(entry) !== receipt[key].identity || (key === "link" ? !entry.isSymbolicLink() : !entry.isFile())) {
			const reason = receipt ? "Installation is out of date; refusing to change" : "Refusing to change";
			throw new Error(`${reason} ${path}: it is not owned by this installation. Move it aside first.`);
		}
		if (key === "link" && readlinkSync(path) !== receipt.link.target) {
			throw new Error(`Installation is out of date: the link target has changed at ${path}. Move it aside first.`);
		}
		if (key === "unit" && digest(readFileSync(path)) !== receipt.unit.sha256) {
			throw new Error(`Installation is out of date: the unit contents have changed at ${path}. Move the unit aside first.`);
		}
		owned.push(path);
	}
	return owned;
}

// Unit specifiers are expanded even in quoted settings. EnvironmentFile takes the whole
// remainder of its line as a literal path, unlike the quoted words in ExecStart/Environment.
function escapeSpecifiers(value: string): string {
	if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error("Control characters in systemd paths are not supported.");
	return value.replaceAll("%", "%%");
}

function unitWord(value: string): string {
	return `"${escapeSpecifiers(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function writeNewFile(path: string, text: string, mode: number): string {
	const fd = openSync(path, "wx", mode);
	try {
		writeFileSync(fd, text);
	} catch (error) {
		unlinkSync(path);
		throw error;
	} finally {
		closeSync(fd);
	}
	return identity(inspect(path)!);
}

function install(paths: InstallPaths, executable: string, env: NodeJS.ProcessEnv): void {
	// The user manager does not read shell startup files. Keep absolute PATH entries so
	// tools found here are also available from the service's different working directory.
	const pathEntries = (env.PATH ?? "/usr/bin:/bin").split(delimiter).filter(isAbsolute);
	const binPath = [...new Set([...pathEntries, dirname(process.execPath), "/usr/bin", "/bin"])].join(delimiter);
	const receipt = readReceipt(paths.receipt);
	const owned = checkOwnership(paths, receipt);
	const reinstall = "Stop and disable the service, then uninstall and install again.";
	if (receipt && owned.length !== 2) throw new Error(`Installation is out of date: the link or unit is missing. ${reinstall}`);
	if (receipt && receipt.link.target !== executable) throw new Error(`Installation is out of date: the link points to another checkout (${receipt.link.target}). ${reinstall}`);
	try {
		accessSync(executable, constants.X_OK);
		if (!statSync(executable).isFile()) throw new Error("not a regular file");
	} catch {
		throw new Error(`Cannot install: the checkout executable at ${executable} is missing or not executable.`);
	}

	const unit = [
		"[Unit]", "Description=Pi Factory daemon", "",
		"[Service]", "Type=simple",
		// ':' disables systemd's shell-like environment substitution (a path can contain '$').
		`ExecStart=${unitWord(`:${executable}`)} serve --service`,
		`Environment=${unitWord(`PATH=${binPath}`)}`,
		`EnvironmentFile=-${escapeSpecifiers(paths.environment)}`,
		"Restart=on-failure", "RestartSec=2s", "",
		"[Install]", "WantedBy=default.target", "",
	].join("\n");
	const unitHash = digest(unit);
	if (receipt && receipt.unit.sha256 !== unitHash) {
		throw new Error(`Installation is out of date: PATH or user unit settings have changed. ${reinstall}`);
	}
	const missing = ["pi", "hc"].filter(tool => !findExecutableOnPath(tool, { PATH: pathEntries.join(delimiter) }));
	if (missing.length) throw new Error(`Missing required executable(s) on absolute PATH entries: ${missing.join(", ")}. Install them and re-run pi-factory install.`);

	const environment = inspect(paths.environment);
	if (environment && !environment.isFile()) throw new Error(`Expected a regular environment file at ${paths.environment}; refusing to replace it.`);
	mkdirSync(dirname(paths.environment), { recursive: true, mode: 0o700 });
	if (!environment) writeNewFile(paths.environment, ENV_TEMPLATE, 0o600);
	if (receipt) return;

	mkdirSync(dirname(paths.link), { recursive: true });
	mkdirSync(dirname(paths.unit), { recursive: true });
	const created = new Map<string, string>();
	try {
		symlinkSync(executable, paths.link);
		const linkId = identity(inspect(paths.link)!);
		created.set(paths.link, linkId);
		const unitId = writeNewFile(paths.unit, unit, 0o644);
		created.set(paths.unit, unitId);
		const evidence: InstallReceipt = {
			version: 2,
			link: { identity: linkId, target: executable },
			unit: { identity: unitId, sha256: unitHash },
		};
		writeNewFile(paths.receipt, `${JSON.stringify(evidence)}\n`, 0o600);
	} catch (error) {
		for (const [path, id] of created) {
			const entry = inspect(path);
			if (entry && identity(entry) === id) unlinkSync(path);
		}
		throw error;
	}
}

export function isServiceUnitInstalled(env: NodeJS.ProcessEnv): boolean {
	try {
		return existsSync(pathsFor(env).unit);
	} catch {
		return false;
	}
}

export function formatDaemonStartAdvice(env: NodeJS.ProcessEnv): string {
	return isServiceUnitInstalled(env)
		? `To start it: ${SERVICE_ENABLE_COMMAND}`
		: `To install the service: ${SERVICE_INSTALL_COMMAND}`;
}

export function describeServiceChange(action: "install" | "uninstall", env: NodeJS.ProcessEnv): string {
	const { link, unit, environment } = pathsFor(env);
	return action === "install"
		? `Install ${link} and ${unit}, with optional settings in ${environment}. This will not start the service.`
		: `Remove the installed ${link} and ${unit}. Stop and disable the unit first if enabled. Environment settings and factory records are kept.`;
}

export function changeService(action: "install" | "uninstall", executable: string, env: NodeJS.ProcessEnv): string {
	const paths = pathsFor(env);
	if (action === "uninstall") {
		const receipt = readReceipt(paths.receipt);
		for (const path of checkOwnership(paths, receipt)) unlinkSync(path);
		if (receipt) unlinkSync(paths.receipt);
		return "Factory service files uninstalled (if present). Environment settings and factory records kept. Run: systemctl --user daemon-reload";
	}
	install(paths, executable, env);
	return [
		`Command: ${paths.link} (ensure ~/.local/bin is on your PATH)`,
		`User unit: ${paths.unit}`,
		`Optional environment file: ${paths.environment}`,
		"The service uses hc; make sure an hc core is reachable from the user service.",
		`To start it: ${SERVICE_ENABLE_COMMAND}`,
		"To run after logout and start at boot, enable lingering: loginctl enable-linger \"$(id -un)\" (may require administrator permission).",
		"Shell-only keys and settings are not inherited. Use Pi's stored credentials or add NAME=value lines to the environment file and keep it private (mode 0600).",
	].join("\n");
}
