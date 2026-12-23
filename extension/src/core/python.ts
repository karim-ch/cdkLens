// What cdkLens needs to know about Python CDK apps: which apps they are, which
// virtualenv they run in, and which aws-cdk-lib they use.

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

/** The first aws-cdk-lib and jsii that record Python frames in creation stacks (found by bisecting releases). */
export const MIN_AWS_CDK_LIB = "2.262.0";
export const MIN_JSII = "1.138.0";

const PYTHON_PROGRAM = /^(pythonw?\d*(\.\d+)*|py|pypy\d*)$/;
const RUNNERS = new Set(["uv", "poetry", "pipenv", "pdm", "rye", "hatch"]);
const VENV_FOLDERS = [".venv", "venv"];

/** The program a command starts with, without its folder or Windows extension. */
export function programOf(word: string | undefined): string {
	return path
		.basename((word ?? "").replace(/\\/g, "/"))
		.replace(/\.(exe|cmd|bat)$/i, "")
		.toLowerCase();
}

/** Does this `app` command from cdk.json run Python: `python app.py`, `uv run app.py`, `.venv/bin/python app.py`… */
export function isPythonCommand(appCommand: string): boolean {
	return appCommand.split(/&&|;/).some((step) => {
		const words = step.trim().split(/\s+/);
		const program = programOf(words[0]);
		return PYTHON_PROGRAM.test(program) || (RUNNERS.has(program) && words[1] === "run");
	});
}

export function isPythonApp(appDir: string): boolean {
	return isPythonCommand(appCommandOf(appDir));
}

export function appCommandOf(appDir: string): string {
	try {
		return String(JSON.parse(fs.readFileSync(path.join(appDir, "cdk.json"), "utf8")).app ?? "");
	} catch {
		return "";
	}
}

/** Every virtualenv from the app up to the filesystem root, nearest first. */
export function virtualEnvs(appDir: string): string[] {
	const found: string[] = [];
	for (let dir = path.resolve(appDir); ; dir = path.dirname(dir)) {
		for (const name of VENV_FOLDERS) {
			if (fs.existsSync(path.join(dir, name, "pyvenv.cfg"))) found.push(path.join(dir, name));
		}
		if (path.dirname(dir) === dir) break;
	}
	return found;
}

/** The folders holding each virtualenv's executables, to put in front of PATH. */
export function virtualEnvBins(appDir: string): string[] {
	return virtualEnvs(appDir).map((env) => path.join(env, process.platform === "win32" ? "Scripts" : "bin"));
}

/** The aws-cdk-lib the app runs with, or undefined when it can't be told without running Python. */
export function awsCdkLibVersion(appDir: string): string | undefined {
	for (const env of [...interpreterEnv(appDir), ...virtualEnvs(appDir)]) {
		for (const sitePackages of sitePackagesOf(env)) {
			const dist = safeReaddir(sitePackages).find((name) => /^aws_cdk_lib-.+\.dist-info$/i.test(name));
			if (dist) return dist.slice("aws_cdk_lib-".length, -".dist-info".length);
		}
	}
	return askInterpreter(appDir);
}

/** The environment of an interpreter the app command names by path, like `../venv/Scripts/python.exe`. */
function interpreterEnv(appDir: string): string[] {
	const first = appCommandOf(appDir).trim().split(/\s+/)[0] ?? "";
	if (!/[\\/]/.test(first)) return [];
	const env = path.dirname(path.dirname(path.resolve(appDir, first)));
	return fs.existsSync(path.join(env, "pyvenv.cfg")) ? [env] : [];
}

function sitePackagesOf(env: string): string[] {
	const lib = path.join(env, "lib");
	const unix = safeReaddir(lib)
		.filter((name) => name.startsWith("python"))
		.map((name) => path.join(lib, name, "site-packages"));
	return [path.join(env, "Lib", "site-packages"), ...unix];
}

function safeReaddir(dir: string): string[] {
	try {
		return fs.readdirSync(dir);
	} catch {
		return [];
	}
}

/** Last resort: ask the app's own `python`, found the way a synth finds it. */
function askInterpreter(appDir: string): string | undefined {
	const key = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
	const PATH = [...virtualEnvBins(appDir), process.env[key] ?? ""].join(path.delimiter);
	const code = "import importlib.metadata as m; print(m.version('aws-cdk-lib'))";
	const run = spawnSync("python", ["-I", "-c", code], {
		cwd: appDir,
		env: { ...process.env, [key]: PATH },
		encoding: "utf8",
		timeout: 10_000,
	});
	const version = run.stdout?.trim();
	return run.status === 0 && /^\d+\.\d+\.\d+/.test(version) ? version : undefined;
}
